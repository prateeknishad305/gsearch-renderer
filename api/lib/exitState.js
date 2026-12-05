'use strict';

// Per-exit capability memory.
//
// Most datacenter IPs are blocked by Google, and many proxy providers do not
// implement HTTP CONNECT at all - they only forward absolute-URI plain HTTP.
// Before this module every request re-probed the same unusable exits and paid
// the full timeout again, which is what made the Google path look permanently
// "blocked" and slow. Exits are labelled once and reused for a while.
//
// kinds:
//   'tunnel' - CONNECT works, the exit can reach https targets
//   'plain'  - only absolute-URI plain HTTP works, so it cannot reach https
//   'gated'  - the tunnel works but the exit got an interstitial
//   'slow'   - the exit answers, but only after the transport gave up
//   'dead'   - the exit does not answer at all
//
// Scopes keep the verdicts of the two transports apart. An exit that refuses
// a plain-HTTP request can still serve a browser render, and an exit that
// Google served an interstitial to still answers the plain endpoint.
//
//   'default' - facts about the exit itself (no CONNECT support at all)
//   'http'    - verdict of the plain-HTTP transport
//   'browser' - verdict of the browser render

const TTL_OK = 10 * 60 * 1000;
const TTL_BAD = 5 * 60 * 1000;

const states = new Map();

function identity(proxy) {
  if (!proxy) return 'direct';
  try {
    const u = new URL(String(proxy));
    const port = u.port || (u.protocol === 'https:' ? '443' : '80');
    const user = u.username ? `${decodeURIComponent(u.username)}@` : '';
    return `${user}${u.hostname}:${port}`;
  } catch {
    return String(proxy);
  }
}

function slot(proxy, create) {
  const id = identity(proxy);
  let entry = states.get(id);
  if (!entry && create) {
    entry = new Map();
    states.set(id, entry);
  }
  return entry || null;
}

function note(proxy, kind, scope = 'default') {
  if (!proxy) return;
  const entry = slot(proxy, true);
  entry.set(scope, { kind, at: Date.now() });
}

function stateOf(proxy, scope) {
  const entry = slot(proxy, false);
  if (!entry) return null;
  const s = entry.get(scope);
  if (!s) return null;
  const ttl = s.kind === 'dead' ? TTL_BAD : TTL_OK;
  if (Date.now() - s.at > ttl) {
    entry.delete(scope);
    return null;
  }
  return s;
}

function get(proxy, scope = 'default') {
  return stateOf(proxy, scope);
}

// An exit without CONNECT support is useless for every https transport, so
// the exit-level verdict applies to every scope.
function canUse(proxy, scope = 'default') {
  const shared = stateOf(proxy, 'default');
  if (shared && (shared.kind === 'plain' || shared.kind === 'dead')) return false;
  const s = stateOf(proxy, scope);
  if (!s) return true;
  return s.kind === 'tunnel' || s.kind === 'gated' || s.kind === 'slow';
}

// Gated exits are tried last: they are worth retrying but should not be the
// first choice. Slow exits come before the gated ones: they work, they only
// need more time.
function sortByReliability(list, scope = 'default') {
  return (list || [])
    .filter(Boolean)
    .map((p) => ({ p, s: stateOf(p, scope) }))
    .sort((a, b) => {
      const rank = (x) => (!x.s ? 1 : x.s.kind === 'tunnel' ? 0 : x.s.kind === 'slow' ? 2 : x.s.kind === 'gated' ? 3 : 4);
      return rank(a) - rank(b);
    })
    .map((x) => x.p);
}

function isTunnel(proxy, scope = 'default') {
  const s = stateOf(proxy, scope);
  return !!s && s.kind === 'tunnel';
}

function isDead(proxy, scope = 'default') {
  const s = stateOf(proxy, scope);
  return !!s && s.kind === 'dead';
}

// A gated exit still works, but Google answers it with the JS shell instead
// of results, so a caller that can choose a transport should not pick it.
function isGated(proxy, scope = 'default') {
  const s = stateOf(proxy, scope);
  return !!s && s.kind === 'gated';
}

function snapshot() {
  const out = {};
  for (const [id, entry] of states.entries()) {
    const scopes = {};
    for (const [scope, value] of entry.entries()) {
      scopes[scope] = { kind: value.kind, age_ms: Date.now() - value.at };
    }
    const main = scopes.default || scopes.browser || scopes.http;
    out[id] = main ? { kind: main.kind, age_ms: main.age_ms, scopes } : { scopes };
  }
  return out;
}

function reset() {
  states.clear();
}

module.exports = {
  note,
  get,
  canUse,
  isTunnel,
  isDead,
  isGated,
  sortByReliability,
  snapshot,
  reset,
  identity,
  TTL_OK,
  TTL_BAD,
};
