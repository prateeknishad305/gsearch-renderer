'use strict';

// The order in which the exits are tried for a Google search.
//
// Three things decide it. The state of the exit says whether it worked
// lately. The reputation of its address says whether the address is known as
// a proxy or a hosting address. The pool says which exits are allowed at
// all. The order is kept here so the request path and the stats endpoint
// read the same order.

const { getShardPool, googleProxyPool, uniqueHosts, classifyProxy } = require('./proxyPool');
const exitState = require('./exitState');
const exitReputation = require('./exitReputation');
const googleIp = require('./googleIp');

function orderedPool() {
  let pool = uniqueHosts(googleProxyPool(getShardPool()));
  pool = googleIp.pickOpen(pool);
  pool = exitState.sortByReliability(pool.filter((p) => exitState.canUse(p, 'browser')), 'browser');
  pool = exitReputation.withoutHosting(pool);
  pool = exitReputation.onlyClasses(pool);
  return exitReputation.order(pool);
}

function snapshot(limit = 25) {
  const pool = orderedPool();
  const out = [];
  for (const proxy of pool.slice(0, limit)) {
    const state = exitState.get(proxy, 'browser');
    out.push({
      proxy,
      kind: classifyProxy(proxy),
      reputation: exitReputation.kindOf(proxy),
      score: exitReputation.score(proxy),
      state: state ? state.kind : 'unknown',
    });
  }
  return { total: pool.length, exits: out };
}

module.exports = { orderedPool, snapshot };
