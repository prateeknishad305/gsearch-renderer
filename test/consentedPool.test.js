'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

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

test('the exits of the pool are used when every other filter puts them aside', () => {
  const file = path.join(os.tmpdir(), `pool-${process.pid}-${Date.now()}.txt`);
  fs.writeFileSync(file, 'http://user:secret@127.0.0.1:8898\n', 'utf8');
  try {
    withEnv(
      {
        PROXY_POOL_FILE: file,
        PROXY_FALLBACK_DIRECT: '0',
        PROXY_SERVER: undefined,
        PROXY_POOL: undefined,
        EXIT_REPUTATION: '1',
        EXIT_REPUTATION_CLASS: 'clean,mobile',
      },
      () => {
        const search = require('../api/search');
        const kept = search.keptPoolProxies();
        assert.equal(kept.length, 1);
        assert.match(kept[0], /127\.0\.0\.1:8898/);
        const tries = search.buildGoogleTries(null, 'g:test|en|us', false);
        assert.ok(tries.length > 0, 'the search has an exit to ask');
        assert.ok(
          tries.every((t) => t !== null && String(t).includes('127.0.0.1:8898')),
          'the search never leaves the machine on its own address'
        );
      }
    );
  } finally {
    fs.unlinkSync(file);
  }
});
