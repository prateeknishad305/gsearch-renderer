'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.GOTO_PREWARM = '0';
process.env.GOOGLE_JITTER_MS = '0';

function withEnv(values, run) {
  const saved = {};
  for (const [key, value] of Object.entries(values)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function poolFile(lines) {
  const file = path.join(os.tmpdir(), `cool-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
  fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
  return file;
}

test('a cooling exit is still asked when no other exit is ready', () => {
  const file = poolFile(['http://op-50:secret@127.0.0.1:8899']);
  try {
    withEnv(
      {
        PROXY_POOL_FILE: file,
        PROXY_FALLBACK_DIRECT: '0',
        PROXY_SERVER: undefined,
        PROXY_POOL: undefined,
        EXIT_REPUTATION: '0',
      },
      () => {
        const search = require('../api/search');
        const googleIp = require('../api/lib/googleIp');
        googleIp.reset();
        const tries = search.buildGoogleTries(null, 'g:cool-a|en|us', false);
        assert.equal(tries.length, 1, 'the pool has one exit to ask');
        const exit = tries[0];

        googleIp.record(exit, 'TIMEOUT');
        assert.ok(googleIp.shouldSkip(exit), 'the exit is cooling down');

        const after = search.buildGoogleTries(null, 'g:cool-b|en|us', false);
        assert.ok(after.length > 0, 'the request still has an exit to ask');
        assert.ok(after.every((t) => t !== null), 'the request never leaves the machine on its own address');

        const { ready, cooling } = search.splitCooling(after);
        assert.equal(ready.length, 0, 'no exit is ready');
        assert.equal(cooling.length, after.length, 'the cooling exit is the last resort');
        googleIp.reset();
      }
    );
  } finally {
    fs.unlinkSync(file);
  }
});

test('the exits that are ready are asked before the cooling ones', () => {
  const file = poolFile(['http://op-51:secret@127.0.0.1:8899', 'http://op-52:secret@127.0.0.1:8899']);
  try {
    withEnv(
      {
        PROXY_POOL_FILE: file,
        PROXY_FALLBACK_DIRECT: '0',
        PROXY_SERVER: undefined,
        PROXY_POOL: undefined,
        EXIT_REPUTATION: '0',
      },
      () => {
        const search = require('../api/search');
        const googleIp = require('../api/lib/googleIp');
        googleIp.reset();
        const tries = search.buildGoogleTries(null, 'g:cool-c|en|us', false);
        assert.equal(tries.length, 2, 'both lines of the bridge are exits');
        const coolingExit = tries[0];
        const readyExit = tries[1];

        googleIp.record(coolingExit, 'TIMEOUT');
        assert.ok(googleIp.shouldSkip(coolingExit));

        const after = search.buildGoogleTries(null, 'g:cool-d|en|us', false);
        const { ready, cooling } = search.splitCooling(after);
        assert.ok(ready.some((p) => p === readyExit), 'the ready exit is asked');
        assert.ok(cooling.some((p) => p === coolingExit), 'the cooling exit waits its turn');
        googleIp.reset();
      }
    );
  } finally {
    fs.unlinkSync(file);
  }
});

test('a cooling exit is asked when the request says it is the last one', async () => {
  const lock = require('../api/lib/googleLock');
  const googleIp = require('../api/lib/googleIp');
  const { runQuery } = require('../api/lib/runner');
  googleIp.reset();

  const proxy = 'http://10.20.30.99:8080';
  googleIp.record(proxy, 'TIMEOUT');
  assert.ok(googleIp.shouldSkip(proxy), 'the exit is cooling down');

  await assert.rejects(
    () => runQuery({ engine: 'google', query: 'site:example.com test', proxy }),
    (err) => err && err.code === 'CIRCUIT_OPEN'
  );
  const afterSkip = googleIp.snapshot();
  const skipped = Object.values(afterSkip).find((s) => s.consecutive_fail > 0);
  assert.equal(skipped.consecutive_fail, 1, 'a skipped exit does not count a failure that never happened');

  const held = await lock.tryAcquire(proxy, 0);
  assert.ok(held);
  try {
    await assert.rejects(
      () => runQuery({ engine: 'google', query: 'site:example.com test', proxy, allowCooling: true }),
      (err) => err && err.code === 'SKIP'
    );
  } finally {
    held.release();
    googleIp.reset();
  }
});
