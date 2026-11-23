'use strict';

// Fast parallel resolution of the encrypted Google redirect links.
//
// The "/goto?url=..." endpoint of Google answers with a 302 and the
// destination in the Location header, but it throttles hard: a burst of
// requests is answered with a challenge page that carries the number of
// seconds to wait, and only the first request of a client usually gets the
// redirect right away.
//
// Two rules keep the resolution fast:
//
//   1. one link per exit and per wave, so a burst never hits the same exit
//      twice (a burst is what triggers the challenge),
//   2. every wave is spread over the whole pool, so the links that are still
//      open are asked again from another exit.
//
// A challenge that asks for a short wait is waited out inside the budget, a
// longer one is left to the background pool, which may take its time.

const { locationOf, challengeOf, hrefOf, isGoogleInternal } = require('./gotoResolve');
const { isCompleteCite } = require('./googleExtract');

function intEnv(name, dflt) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) && v > 0 ? v : dflt;
}

// Links per exit and wave. One is the value that works: every extra request
// on an exit raises the wait of the challenge that comes back, so an exit is
// asked once per wave and the wave is spread over as many exits as there are.
const PER_EXIT = intEnv('GOTO_FANOUT_PER_EXIT', 1);
const MAX_EXITS = intEnv('GOTO_FANOUT_EXITS', 32);
const TIMEOUT_MS = intEnv('GOTO_FANOUT_TIMEOUT_MS', 2500);
const RETRY_WAIT_MS = intEnv('GOTO_FANOUT_RETRY_WAIT_MS', 2500);
const DEFAULT_BUDGET_MS = intEnv('GOTO_FANOUT_BUDGET_MS', 3000);
// A challenge that asks for hours does not make the exit usable again in this
// session, but it does not have to block it forever either.
const CHALLENGE_CAP_MS = intEnv('GOTO_CHALLENGE_CAP_MS', 30 * 60 * 1000);
const GOTO_HOST = 'www.google.com';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function debugOn() {
  return String(process.env.GOTO_DEBUG || '0') === '1';
}

function keyOf(proxy) {
  return String(proxy || '');
}

// When an exit was used the last time. The exit that was used the longest
// ago is the one that is most likely to answer right away.
const usedAt = new Map();

// The exits whose tunnel is already open. They are asked first: their links
// are answered without the handshake of a new tunnel.
const warmedAt = new Map();

// The exits that answered with a redirect the last time. They are the exits
// that Google does not challenge, so they are asked before the others.
const resolvedAt = new Map();

// How often every exit was asked. The exit that was never asked is the exit
// that still answers with a redirect, so the exits that were used the least
// are asked first. The background worker asks for minutes, the request asks
// for seconds, and both share the same pool.
const askedCount = new Map();

// The exits that answered with a challenge. The challenge carries the number
// of seconds that Google wants the client to wait, so the exit is not asked
// again before that time is over. A wave that keeps hitting the same
// challenged exits answers nothing, so they are asked last.
const challengeUntil = new Map();

// The exits that a running fanout is using. Two fanouts that ask the same
// exit at the same time get the challenge page for the second one, so every
// fanout claims its exits and the next one takes the rest.
const claims = new Map();
const CLAIM_TTL_MS = intEnv('GOTO_FANOUT_CLAIM_TTL_MS', 30000);
let ownerSeq = 0;

function poolExits() {
  try {
    const { getLivePool } = require('./proxyFetch');
    return getLivePool();
  } catch {
    return [];
  }
}

function isBusy(proxy, owner, now) {
  const claim = claims.get(keyOf(proxy));
  if (!claim) return false;
  if (claim.owner === owner) return false;
  return now - claim.at < CLAIM_TTL_MS;
}

// The exits of the fanout: the free ones first, then the ones with an open
// tunnel, then the ones that were used the longest time ago.
function pickExits(primary, pool, wanted, owner = '') {
  const seen = new Set();
  const rest = [];
  const pushRest = (p) => {
    if (!p) return;
    const k = keyOf(p);
    if (seen.has(k)) return;
    seen.add(k);
    rest.push(p);
  };
  pushRest(primary);
  for (const p of pool || []) pushRest(p);
  const now = Date.now();
  rest.sort((a, b) => {
    const busyA = isBusy(a, owner, now);
    const busyB = isBusy(b, owner, now);
    if (busyA !== busyB) return busyA ? 1 : -1;
    const waitA = (challengeUntil.get(keyOf(a)) || 0) - now;
    const waitB = (challengeUntil.get(keyOf(b)) || 0) - now;
    const deadA = waitA > 0;
    const deadB = waitB > 0;
    if (deadA !== deadB) return deadA ? 1 : -1;
    const countA = askedCount.get(keyOf(a)) || 0;
    const countB = askedCount.get(keyOf(b)) || 0;
    if (countA !== countB) return countA - countB;
    const solvedA = resolvedAt.get(keyOf(a)) || 0;
    const solvedB = resolvedAt.get(keyOf(b)) || 0;
    if (solvedA !== solvedB) return solvedB - solvedA;
    const warmA = warmedAt.get(keyOf(a)) || 0;
    const warmB = warmedAt.get(keyOf(b)) || 0;
    if (warmA !== warmB) return warmB - warmA;
    return (usedAt.get(keyOf(a)) || 0) - (usedAt.get(keyOf(b)) || 0);
  });
  return rest.slice(0, Math.max(1, wanted));
}

function claimExits(owner, exits) {
  const now = Date.now();
  for (const p of exits) claims.set(keyOf(p), { owner, at: now });
}

// Opens the tunnels of the exits while the page is still rendering. The
// handshake of a tunnel is paid once and every later redirect of that exit
// costs a fraction of it, so the links are answered much faster.
async function prewarmExits(options = {}) {
  if (String(process.env.GOTO_PREWARM || '1') === '0') return 0;
  const { prewarmTunnels } = require('./proxyHttp');
  const pool = Array.isArray(options.proxies) ? options.proxies : poolExits();
  const count = Number.isFinite(options.count)
    ? options.count
    : intEnv('GOTO_PREWARM_EXITS', Math.max(4, Math.min(MAX_EXITS, 8)));
  const exits = pickExits(options.primaryProxy, pool, count);
  if (!exits.length) return 0;
  for (const p of exits) warmedAt.set(keyOf(p), Date.now());
  await prewarmTunnels(exits, GOTO_HOST, {
    count,
    timeoutMs: intEnv('GOTO_PREWARM_TIMEOUT_MS', 6000),
  });
  return exits.length;
}

// Distributes the links over the exits: PER_EXIT links per exit, the rest is
// left for the next wave.
function chunkLinks(targets, exits, perExit) {
  const chunks = exits.map(() => []);
  let cursor = 0;
  for (const link of targets) {
    let placed = false;
    for (let k = 0; k < exits.length; k += 1) {
      const idx = (cursor + k) % exits.length;
      if (chunks[idx].length < perExit) {
        chunks[idx].push(link);
        cursor = idx + 1;
        placed = true;
        break;
      }
    }
    if (!placed) break;
  }
  return chunks
    .map((links, idx) => ({ proxy: exits[idx], links }))
    .filter((chunk) => chunk.links.length);
}

function targetOf(location) {
  let target = String(location || '').trim();
  if (target.startsWith('/')) target = `https://www.google.com${target}`;
  if (!/^https?:\/\//i.test(target)) return '';
  if (isGoogleInternal(target)) return '';
  return target;
}

// Asks one exit for one link.
//
//   { status: 'resolved', target }
//   { status: 'challenge', wait, href }  -> the link may be asked again later
//   { status: 'failed' }
async function resolveOne(proxy, link, deadlineAt, timeoutMs, retryWaitMs) {
  const { getViaProxy, tunnelAgentFor } = require('./proxyHttp');
  let href = link.href;
  askedCount.set(keyOf(proxy), (askedCount.get(keyOf(proxy)) || 0) + 1);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const left = deadlineAt - Date.now();
    if (left <= 150) return { status: 'failed' };
    let res = null;
    const started = Date.now();
    try {
      const agent = tunnelAgentFor(proxy, GOTO_HOST, { timeoutMs });
      res = await getViaProxy(proxy, `https://${GOTO_HOST}${href}`, {
        timeoutMs: Math.max(250, Math.min(timeoutMs, left)),
        agent,
      });
    } catch (err) {
      if (debugOn()) {
        const why = String((err && err.message) || err).replace(/\s+/g, ' ').slice(0, 120);
        console.error(`[goto] link failed in ${Date.now() - started}ms proxy=${keyOf(proxy)} err=${why}`);
      }
      return { status: 'failed' };
    }
    const took = Date.now() - started;
    const target = targetOf(locationOf(res && res.headers));
    if (target) {
      resolvedAt.set(keyOf(proxy), Date.now());
      if (debugOn()) console.error(`[goto] link resolved in ${took}ms proxy=${keyOf(proxy)}`);
      return { status: 'resolved', target };
    }
    const challenge = challengeOf(res && res.body);
    if (!challenge) {
      if (debugOn()) console.error(`[goto] link empty in ${took}ms status=${res && res.status} proxy=${keyOf(proxy)}`);
      return { status: 'failed' };
    }
    if (debugOn()) console.error(`[goto] link challenge in ${took}ms wait=${challenge.wait}s proxy=${keyOf(proxy)}`);
    // The exit is out of reach until the wait that Google asked for is over.
    const until = Date.now() + Math.min(challenge.wait * 1000, CHALLENGE_CAP_MS);
    const known = challengeUntil.get(keyOf(proxy)) || 0;
    if (until > known) challengeUntil.set(keyOf(proxy), until);
    if (challenge.wait > retryWaitMs) return { status: 'challenge', wait: challenge.wait, href: challenge.href };
    if (Date.now() + challenge.wait >= deadlineAt) return { status: 'challenge', wait: challenge.wait, href: challenge.href };
    await sleep(challenge.wait);
    href = challenge.href;
  }
  return { status: 'failed' };
}

// Asks a wave of links and never runs past the deadline: the answers that
// arrive late are dropped, the link stays open for the background pool.
//
// Every link is asked on more than one exit: the token of a link works on
// every exit, and only a part of the exits answers with a redirect, so the
// link that is asked on three exits is much more likely to be read than the
// link that is asked once.
async function askWave(assignments, deadlineAt, timeoutMs, retryWaitMs) {
  const groups = new Map();
  for (const one of assignments) {
    const key = one.link.href;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(one);
  }
  const asked = Promise.all(
    [...groups.values()].map((group) => askLink(group, deadlineAt, timeoutMs, retryWaitMs))
  ).then((list) => {
    const out = new Map();
    let i = 0;
    for (const href of groups.keys()) {
      out.set(href, list[i]);
      i += 1;
    }
    return out;
  });
  const answers = await Promise.race([
    asked,
    new Promise((resolve) => {
      const left = deadlineAt - Date.now();
      const timer = setTimeout(() => resolve(null), Math.max(0, left));
      if (timer.unref) timer.unref();
    }),
  ]);
  if (!(answers instanceof Map)) return new Map();
  return answers;
}

// The first exit that reads the destination wins. When every exit answers with
// a challenge, the shortest wait is kept: the link is asked again later.
function askLink(group, deadlineAt, timeoutMs, retryWaitMs) {
  return new Promise((resolve) => {
    let open = group.length;
    let best = null;
    for (const one of group) {
      resolveOne(one.proxy, one.link, deadlineAt, timeoutMs, retryWaitMs).then((answer) => {
        if (answer && answer.status === 'resolved') {
          resolve(answer);
          return;
        }
        if (answer && answer.status === 'challenge' && (!best || answer.wait < best.wait)) {
          best = answer;
        }
        open -= 1;
        if (open === 0) resolve(best || { status: 'failed' });
      });
    }
  });
}

// Spreads the links over the exits: every link gets its own exit, and the
// links that are left are asked on the exits that are still free.
function planAssignments(links, exits, redundancy) {
  const assignments = [];
  if (!exits.length) return assignments;
  const round = Math.max(1, Math.min(redundancy, exits.length));
  links.forEach((link, idx) => {
    for (let r = 0; r < round; r += 1) {
      const exit = exits[(idx * round + r) % exits.length];
      if (assignments.some((one) => one.link === link && one.proxy === exit)) continue;
      assignments.push({ proxy: exit, link });
    }
  });
  return assignments;
}

// Resolves the redirect links of the results over the exits of the pool.
//
// Returns the results with the exact destination of every link that could be
// read. The links that stay open keep their state, so the caller can hand them
// to the background pool.
async function resolveFanout(results, options = {}) {
  const list = Array.isArray(results) ? results : [];
  if (!list.length) return list;

  const links = list.map((item) => ({ item, href: hrefOf(item) })).filter((x) => x.href);
  if (!links.length) return list;

  const limit = Math.min(links.length, Number.isFinite(options.limit) ? options.limit : 40);
  const targets = links.slice(0, limit);

  const budgetMs = Number.isFinite(options.budgetMs) ? options.budgetMs : DEFAULT_BUDGET_MS;
  const hardDeadline = Number.isFinite(options.deadlineAt) ? options.deadlineAt : Date.now() + budgetMs;
  const deadlineAt = Math.min(hardDeadline, Date.now() + budgetMs);
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : TIMEOUT_MS;
  const retryWaitMs = Number.isFinite(options.retryWaitMs) ? options.retryWaitMs : RETRY_WAIT_MS;

  const pool = Array.isArray(options.proxies) ? options.proxies : poolExits();
  const perExit = Number.isFinite(options.perExit) ? options.perExit : PER_EXIT;
  const redundancy = Number.isFinite(options.redundancy)
    ? options.redundancy
    : intEnv('GOTO_FANOUT_REDUNDANCY', 3);
  const wanted = Math.min(
    Number.isFinite(options.exits) ? options.exits : MAX_EXITS,
    Math.max(1, Math.ceil(targets.length * redundancy / perExit))
  );
  const owner = options.owner || `fanout-${(ownerSeq += 1)}`;
  const exits = pickExits(options.primaryProxy, pool, wanted, owner);
  if (!exits.length) return list;
  claimExits(owner, exits);

  const found = new Map();
  let pending = targets.map((link) => ({ ...link, readyAt: 0 }));

  while (pending.length) {
    const now = Date.now();
    if (now >= deadlineAt - 250) break;
    const ready = pending.filter((link) => link.readyAt <= now);
    if (!ready.length) {
      const nextReady = Math.min(...pending.map((link) => link.readyAt));
      const sleepMs = Math.min(nextReady - Date.now(), deadlineAt - Date.now() - 250);
      if (sleepMs <= 0) break;
      await sleep(Math.max(20, sleepMs));
      continue;
    }

    const chunks = chunkLinks(ready, exits, perExit);
    const assignments = planAssignments(ready, exits, redundancy);
    const answers = await askWave(assignments, deadlineAt, timeoutMs, retryWaitMs);
    for (const chunk of chunks) usedAt.set(keyOf(chunk.proxy), Date.now());
    for (const one of assignments) usedAt.set(keyOf(one.proxy), Date.now());

    const next = [];
    // The links that are still waiting for their own delay stay in the queue.
    for (const link of pending) {
      if (link.readyAt > now) next.push(link);
    }
    const asked = new Set(assignments.map((one) => one.link.href));
    for (const link of ready) {
      const answer = answers.get(link.href);
      if (!answer) continue;
      if (answer.status === 'resolved') {
        found.set(link.href, answer.target);
        continue;
      }
      if (answer.status === 'challenge') {
        next.push({ ...link, href: answer.href, readyAt: Date.now() + answer.wait });
      }
    }
    // The links that did not fit into this wave (more links than exits) stay
    // in the queue for the next wave.
    for (const link of ready) {
      if (!asked.has(link.href)) next.push(link);
    }
    pending = next;
  }

  if (!found.size) return keepOpen(list);
  return list.map((r) => {
    const href = hrefOf(r);
    if (!href) return r;
    const target = found.get(href);
    if (target) {
      const { gotoHref, ...rest } = r;
      return { ...rest, url: target, resolved: true };
    }
    // The destination was not readable: the hit stays with the display URL of
    // the result. It is cut short, but a hit that is dropped is a hit that is
    // lost, and the background pool replaces the URL with the exact one as
    // soon as it reads it. A display URL that is complete is the address
    // itself, so that hit is exact and does not need the pool.
    if (r.fallbackUrl && !isCompleteCite(r)) return { ...r, url: r.fallbackUrl, gotoHref: href, pending: true };
    if (r.fallbackUrl) return { ...r, url: r.fallbackUrl, gotoHref: href, resolved: true };
    return { ...r, gotoHref: href, pending: true };
  });
}

// Keeps the hits of a list whose redirect is still open with their display URL.
function keepOpen(list) {
  return list.map((r) => {
    const href = hrefOf(r);
    if (!href) return r;
    if (r.fallbackUrl && !isCompleteCite(r)) return { ...r, url: r.fallbackUrl, gotoHref: href, pending: true };
    if (r.fallbackUrl) return { ...r, url: r.fallbackUrl, gotoHref: href, resolved: true };
    return { ...r, gotoHref: href, pending: true };
  });
}

function stats() {
  return {
    per_exit: PER_EXIT,
    max_exits: MAX_EXITS,
    timeout_ms: TIMEOUT_MS,
    budget_ms: DEFAULT_BUDGET_MS,
    used_exits: usedAt.size,
    warm_exits: warmedAt.size,
  };
}

module.exports = {
  resolveFanout,
  pickExits,
  chunkLinks,
  planAssignments,
  targetOf,
  stats,
  prewarmExits,
  PER_EXIT,
  MAX_EXITS,
};
