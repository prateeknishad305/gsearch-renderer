'use strict';

const { isCompleteCite } = require('./googleExtract');

// Resolver for the encrypted Google redirect links.
//
// The organic links of a modern SERP point at "/goto?url=CAES..." instead of
// the destination. The destination is only in the Location header of that
// redirect, so the link has to be followed to get the exact URL (path
// included).
//
// Google throttles the endpoint: the first requests answer with the redirect,
// the next ones answer with a challenge page that carries a fresh token and
// the number of seconds to wait before it may be used. The resolver therefore
// works in rounds: everything pending is asked at once, the challenge delay is
// honoured, and the fresh tokens are asked again. The whole procedure stays
// inside a time budget, and the links that stay unresolved keep the display
// URL of the result.
//
// The transport is pluggable: the browser context answers the requests with
// the cookies of the render, a plain HTTPS request through the same exit
// answers them without touching the browser pool. The plain transport is the
// one used in the background.

function intEnv(name, dflt) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) && v >= 0 ? v : dflt;
}

// A relative Google redirect ("/goto?url=...", "/url?q=...").
function isGoogleRel(url) {
  return /^\/(?:goto|url)\?/i.test(String(url || ''));
}

function challengeOf(body) {
  const m = String(body || '').match(/content="(\d+)\s*;\s*url=([^"]+)"/i);
  if (!m) return null;
  const href = m[2];
  if (!isGoogleRel(href)) return null;
  return { href, wait: Math.max(1, Number(m[1]) || 1) * 1000 };
}

function isGoogleInternal(target) {
  try {
    const u = new URL(target);
    return /(^|\.)google\.[a-z.]+$/i.test(u.hostname) && isGoogleRel(u.pathname + u.search);
  } catch {
    return false;
  }
}

function locationOf(headers) {
  if (!headers) return '';
  const lower = {};
  for (const key of Object.keys(headers)) lower[key.toLowerCase()] = headers[key];
  return String(lower.location || '');
}

// The redirect link of a result: either the link itself or the one that was
// kept when a previous attempt could not read it.
function hrefOf(result) {
  const href = String((result && (result.gotoHref || result.url)) || '');
  return isGoogleRel(href) ? href : '';
}

// Follows the redirects of the given results.
//
// fetchLink(href, timeoutMs) has to answer { status, headers, body }.
//
// Returns the list with the destinations filled in. A link that stays
// unresolved keeps its display URL (fallbackUrl) when it has one, otherwise it
// keeps the redirect itself: the caller decides what to do with it.
async function resolveRedirects(results, options = {}) {
  const list = Array.isArray(results) ? results : [];
  const limit = Number.isFinite(options.limit) ? options.limit : 20;
  const pending = list.filter((r) => r && hrefOf(r)).slice(0, limit);
  if (!pending.length) return list;

  const fetchLink = options.fetchLink;
  if (typeof fetchLink !== 'function') return list;

  const budgetMs = Number.isFinite(options.budgetMs) ? options.budgetMs : intEnv('GOTO_BUDGET_MS', 50000);
  const timeout = Number.isFinite(options.timeoutMs) ? options.timeoutMs : intEnv('GOTO_TIMEOUT_MS', 6000);
  const now = Date.now();
  const hardDeadline = Number.isFinite(options.deadlineAt) ? options.deadlineAt : now + budgetMs;
  const deadline = Math.min(now + budgetMs, hardDeadline) - 400;
  const maxWait = Number.isFinite(options.maxWait) ? options.maxWait : intEnv('GOTO_CHALLENGE_MAX_WAIT', 45000);
  const rounds = Number.isFinite(options.rounds) ? options.rounds : 12;
  const debug = String(process.env.GOTO_DEBUG || '0') === '1';

  const resolved = new Map();
  // "readyAt" keeps the wait that Google asked for: a link may only be asked
  // again once its own delay has passed, otherwise the token is refused.
  const state = pending.map((r) => ({
    item: r,
    origin: hrefOf(r),
    href: hrefOf(r),
    wait: 0,
    readyAt: 0,
    dead: false,
  }));

  for (let round = 0; round < rounds; round += 1) {
    const open = state.filter((s) => !s.dead && s.href);
    if (!open.length) break;
    const nowMs = Date.now();
    const batch = open.filter((s) => s.readyAt <= nowMs);
    if (!batch.length) {
      // Every pending link is still waiting for its own delay: sleep until the
      // first one becomes usable again.
      const nextReady = Math.min(...open.map((s) => s.readyAt));
      const remaining = deadline - Date.now();
      if (nextReady > deadline || remaining < 500) break;
      await new Promise((r) => setTimeout(r, Math.max(50, Math.min(nextReady - Date.now(), remaining - 400))));
      continue;
    }
    const roundTimeout = Math.max(1000, Math.min(timeout, deadline - Date.now()));
    if (roundTimeout < 1000) break;
    await Promise.all(
      batch.map(async (s) => {
        try {
          const res = await fetchLink(s.href, roundTimeout);
          const loc = locationOf(res && res.headers);
          if (loc) {
            let target = String(loc).trim();
            if (target.startsWith('/')) target = `https://www.google.com${target}`;
            if (/^https?:\/\//i.test(target) && !isGoogleInternal(target)) {
              // The destination belongs to the link of the result and to the
              // token that answered it: a challenge replaces the token, the
              // result keeps its own link.
              resolved.set(s.origin, target);
              resolved.set(s.href, target);
              s.dead = true;
              return;
            }
          }
          const challenge = challengeOf(res && res.body);
          if (challenge) {
            // A challenge that asks for a long wait cannot be served inside the
            // budget: that hit keeps its display URL instead of stalling the
            // whole page and consuming requests the other links need.
            if (challenge.wait > maxWait) {
              s.dead = true;
              return;
            }
            s.href = challenge.href;
            s.wait = challenge.wait;
            s.readyAt = Date.now() + challenge.wait;
            return;
          }
          // The token was refused (400/429). Give it another chance after a
          // short pause while the budget allows it.
          s.wait = 2000;
          s.readyAt = Date.now() + 2000;
        } catch {
          s.wait = 2000;
          s.readyAt = Date.now() + 2000;
        }
      })
    );
    const waiting = state.filter((s) => !s.dead && s.href);
    if (debug) {
      const nextReady = waiting.length ? Math.min(...waiting.map((s) => s.readyAt)) : 0;
      console.error(
        `[goto] round ${round} resolved=${resolved.size} pending=${waiting.length} next=${Math.max(
          0,
          Math.round((nextReady - Date.now()) / 1000)
        )}s left=${Math.round((deadline - Date.now()) / 1000)}s`
      );
    }
    if (!waiting.length) break;
    const remaining = deadline - Date.now();
    if (remaining < 1500) break;
    const nextReady = Math.min(...waiting.map((s) => s.readyAt));
    if (nextReady > deadline) break;
  }

  return list
    .map((r) => {
      if (!r) return r;
      const href = hrefOf(r);
      if (!href) return r;
      const real = resolved.get(href);
      if (real) {
        const { gotoHref, ...rest } = r;
        return { ...rest, url: real, resolved: true };
      }
      // The redirect could not be read: the display URL is lossy but better
      // than dropping the hit. The redirect link is kept, the background job
      // can ask for it again. A display URL that is complete is the address
      // itself, so that hit is exact already.
      if (r.fallbackUrl && !isCompleteCite(r)) return { ...r, url: r.fallbackUrl, gotoHref: href };
      if (r.fallbackUrl) return { ...r, url: r.fallbackUrl, gotoHref: href, resolved: true };
      // No display URL at all: the link is kept as it is, because the clear
      // text destination can still be found in the page payload. The caller
      // drops it if nothing fills it in.
      return { ...r, gotoHref: href };
    })
    .filter(Boolean);
}

module.exports = { resolveRedirects, isGoogleRel, hrefOf, challengeOf, isGoogleInternal, locationOf, isCompleteCite };
