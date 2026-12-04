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
//   'tunnel'  - CONNECT works, the exit can reach https targets
//   'plain'   - only absolute-URI plain HTTP works, so it cannot reach https
//   'gated'   - the tunnel works but the exit got an interstitial
//   'captcha' - Google served this exit a challenge, it has to cool down
//   'abuse'   - Google served this exit the "unusual traffic" page
//   'dead'    - the exit does not answer at all

const TTL_OK = 10 * 60 * 1000;
const TTL_BAD = 5 * 60 * 1000;
// A captcha or an abuse page says more about the exit than a broken
// connection does: the exit is reachable and Google is suspicious of it, so
// it needs a longer cooldown before it is used again.
const TTL_BLOCKED = Math.max(
  60000,
  parseInt(process.env.EXIT_BLOCK_TTL_MS, 10) || 20 * 60 * 1000,
);

const states = new Map();

function identity(proxy) {
  if (!proxy) return 'direct';
  try {
    const u = new URL(String(proxy));
    return `${u.hostname}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`;
  } catch {
    return String(proxy);
  }
}

function note(proxy, kind) {
  if (!proxy) return;
  states.set(identity(proxy), { kind, at: Date.now() });
}

function get(proxy) {
  const s = states.get(identity(proxy));
  if (!s) return null;
  const ttl = ttlFor(s.kind);
  if (Date.now() - s.at > ttl) {
    states.delete(identity(proxy));
    return null;
  }
  return s;
}

function ttlFor(kind) {
  if (kind === 'dead') return TTL_BAD;
  if (kind === 'captcha' || kind === 'abuse') return TTL_BLOCKED;
  return TTL_OK;
}

// Unknown exits are allowed one probe; known-bad exits are skipped outright.
// A 'gated' exit still works, it just answered with an interstitial, so it
// stays usable. A 'captcha' or an 'abuse' exit is skipped until it cooled
// down: asking the same exit again only produces another challenge.
function canUse(proxy) {
  const s = get(proxy);
  if (!s) return true;
  return s.kind === 'tunnel' || s.kind === 'gated';
}

// Gated exits are tried last: they are worth retrying but should not be the
// first choice.
function sortByReliability(list) {
  return (list || [])
    .filter(Boolean)
    .map((p) => ({ p, s: get(p) }))
    .sort((a, b) => {
      const rank = (x) => (!x.s ? 1 : x.s.kind === 'tunnel' ? 0 : x.s.kind === 'gated' ? 2 : 3);
      return rank(a) - rank(b);
    })
    .map((x) => x.p);
}

function isTunnel(proxy) {
  const s = get(proxy);
  return !!s && s.kind === 'tunnel';
}

function isDead(proxy) {
  const s = get(proxy);
  return !!s && s.kind === 'dead';
}

// A gated exit still works, but Google answers it with the JS shell instead
// of results, so a caller that can choose a transport should not pick it.
function isGated(proxy) {
  const s = get(proxy);
  return !!s && s.kind === 'gated';
}

function snapshot() {
  const out = {};
  for (const [k, v] of states.entries()) out[k] = { kind: v.kind, age_ms: Date.now() - v.at };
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
  TTL_BLOCKED,
  ttlFor,
};
