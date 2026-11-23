'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

process.env.GOTO_PREWARM = '0';
process.env.GOOGLE_JITTER_MS = '0';

const lock = require('../api/lib/googleLock');
const { runQuery } = require('../api/lib/runner');

test('a busy exit is skipped instead of queued', async () => {
  const proxy = 'http://10.20.30.40:8080';
  const held = await lock.tryAcquire(proxy, 0);
  assert.ok(held, 'the first render takes the exit');

  const started = Date.now();
  await assert.rejects(
    () => runQuery({ engine: 'google', query: 'site:example.com test', proxy }),
    (err) => err && err.code === 'SKIP'
  );
  assert.ok(Date.now() - started < 1000, 'the request does not wait for the exit');

  held.release();
});

test('the exit is free again after the render', async () => {
  const proxy = 'http://10.20.30.42:8080';
  const held = await lock.tryAcquire(proxy, 0);
  assert.ok(held);
  held.release();

  const again = await lock.tryAcquire(proxy, 0);
  assert.ok(again, 'the exit can be used by the next render');
  again.release();
});
