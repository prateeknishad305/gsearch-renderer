'use strict';

const { proxyKey, intEnv } = require('./google');

const slots = Object.create(null);

function openAfter() {
  return Math.max(1, intEnv('GOOGLE_IP_FAILS', 1));
}

function openMs() {
  return Math.max(1000, intEnv('GOOGLE_IP_COOLDOWN_MS', 180000));
}

// An exit that keeps failing is left alone for longer and longer: the first
// failure waits out one cooldown, the next one waits out twice as long, and
// the cap keeps the list from forgetting an exit forever. An exit that
// answers again starts at the first cooldown again.
function cooldownMs(slot) {
  const base = openMs();
  const cap = Math.max(base, intEnv('GOOGLE_IP_COOLDOWN_MAX_MS', 1800000));
  const extra = Math.max(0, (slot.consecutive_fail || 0) - openAfter());
  return Math.min(cap, base * Math.pow(2, extra));
}

function slot(proxy) {
  const k = proxyKey(proxy);
    if (!slots[k]) {
    slots[k] = {
      ok: 0,
      blocked: 0,
      empty: 0,
      error: 0,
      consecutive_fail: 0,
      skip_until: 0,
      last_code: null,
      last_ok_ms: 0,
      uses: 0,
      scoped_ok: 0,
      scoped_bad: 0,
      last_scoped_ms: 0,
    };
  }
  return slots[k];
}

function isOpen(proxy) {
  return Date.now() < (slot(proxy).skip_until || 0);
}

function shouldSkip(proxy) {
  return !!proxy && isOpen(proxy);
}

function remainingMs(proxy) {
  return Math.max(0, (slot(proxy).skip_until || 0) - Date.now());
}

function record(proxy, code) {
  const s = slot(proxy);
  s.last_code = code || null;
  s.uses += 1;
  if (code === 'OK') {
    s.ok += 1;
    s.consecutive_fail = 0;
    s.skip_until = 0;
    s.last_ok_ms = Date.now();
    return;
  }
  if (code === 'BLOCKED' || code === 'SORRY') s.blocked += 1;
  else if (code === 'EMPTY_RESULTS' || code === 'SOFT_BLOCK') s.empty += 1;
  else s.error += 1;
  s.consecutive_fail += 1;
  if (s.consecutive_fail >= openAfter()) s.skip_until = Date.now() + cooldownMs(s);
}

// An exit that answered Google recently does not need the extra probe
// request: the probe only tells that the exit is reachable, and a render that
// worked proves more than that.
function goodAfterMs() {
  const v = parseInt(process.env.GOOGLE_GOOD_TTL_MS, 10);
  return Number.isFinite(v) && v > 0 ? v : 300000;
}

function isGood(proxy) {
  if (!proxy) return false;
  const s = slot(proxy);
  if (!s.last_ok_ms) return false;
  if (s.skip_until && Date.now() < s.skip_until) return false;
  return Date.now() - s.last_ok_ms < goodAfterMs();
}

// Google answers some exits with the site-scoped SERP of a site dork and
// others with a broad one. The exits that answered with hits of the requested
// site are remembered, so the next dork does not have to find them again.
function scopedTtlMs() {
  const v = parseInt(process.env.GOOGLE_SCOPED_TTL_MS, 10);
  return Number.isFinite(v) && v > 0 ? v : 600000;
}

function recordScoped(proxy, scoped) {
  if (!proxy) return;
  const s = slot(proxy);
  if (scoped) {
    s.scoped_ok += 1;
    s.last_scoped_ms = Date.now();
  } else {
    s.scoped_bad += 1;
  }
}

function isScoped(proxy) {
  if (!proxy) return false;
  return scopedFromSlot(slot(proxy));
}

// The scope memory of a slot: the exit answered a site dork with hits of
// that site, and the answer is still fresh enough to be asked first.
function scopedFromSlot(s) {
  if (!s || !s.last_scoped_ms) return false;
  if (s.skip_until && Date.now() < s.skip_until) return false;
  return Date.now() - s.last_scoped_ms < scopedTtlMs();
}

function snapshot() {
  const now = Date.now();
  const out = {};
  for (const [k, s] of Object.entries(slots)) {
    out[k] = {
      ok: s.ok,
      blocked: s.blocked,
      empty: s.empty,
      error: s.error,
      consecutive_fail: s.consecutive_fail,
      open: now < s.skip_until,
      skip_remaining_ms: Math.max(0, s.skip_until - now),
      last_code: s.last_code,
      last_ok_ms: s.last_ok_ms,
      uses: s.uses,
      scoped_ok: s.scoped_ok,
      scoped_bad: s.scoped_bad,
      last_scoped_ms: s.last_scoped_ms,
      scoped: scopedFromSlot(s),
    };
  }
  return out;
}

function reset() {
  for (const k of Object.keys(slots)) delete slots[k];
}

function pickOpen(list) {
  return (list || []).filter((p) => !isOpen(p));
}

module.exports = { isOpen, shouldSkip, remainingMs, record, snapshot, reset, pickOpen, proxyKey, openAfter, openMs, isGood, goodAfterMs, recordScoped, isScoped, scopedTtlMs };
