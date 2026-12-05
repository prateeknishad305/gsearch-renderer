'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { stickyKeyFor } = require('../api/search');

test('a query without a session is remembered by its own query', () => {
  assert.equal(stickyKeyFor('google', 'weather', 'en', 'us', ''), 'g:weather|en|us');
});

test('a session id keeps one exit for every query of that session', () => {
  assert.equal(stickyKeyFor('google', 'weather', 'en', 'us', 'client-42'), 's:client-42');
  assert.equal(stickyKeyFor('google', 'restaurants', 'en', 'us', 'client-42'), 's:client-42');
});

test('only Google remembers an exit, the other engines have no exit to keep', () => {
  assert.equal(stickyKeyFor('bing', 'weather', 'en', 'us', 'client-42'), '');
  assert.equal(stickyKeyFor('duckduckgo', 'weather', 'en', 'us', ''), '');
});
