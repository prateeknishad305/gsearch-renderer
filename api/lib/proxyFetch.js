'use strict';

const http = require('http');
const net = require('net');
const { URL } = require('url');
const { splitPool, intEnv, normalizeProxy, setProxyKinds, setProxySchemes, setVerifiedProxies, markProxyScheme } = require('./proxyPool');

const PROXY_FETCH_URL = 'https://etherealproxyfetch.onrender.com/live.txt';

let livePool = [];
let refreshTimer = null;
let inFlight = null;
const state = {
  url: PROXY_FETCH_URL,
  last_fetch_ms: 0,
  last_ok_ms: 0,
  fetched: 0,
  checked: 0,
  alive: 0,
  error: null,
};

function fetchUrl() {
  return String(process.env.PROXY_FETCH_URL || PROXY_FETCH_URL).trim() || PROXY_FETCH_URL;
}

function enabled() {
  if (String(process.env.PROXY_FETCH || '1') === '0') return false;
  if (String(process.env.PROXY_POOL || '').trim()) return false;
  return true;
}

function proxyAuthHeader(u) {
  if (!u.username) return undefined;
  const user = decodeURIComponent(u.username);
  const pass = decodeURIComponent(u.password || '');
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

// A SOCKS5 proxy cannot answer a CONNECT request -- it answers a SOCKS
// handshake instead.  A feed that carries both kinds is common, and a check
// that only speaks HTTP throws the SOCKS entries away even though they are
// the ones a browser can use.
function checkSocks5(proxy, timeoutMs, host) {
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(proxy);
    } catch {
      resolve('refused');
      return;
    }
    const port = Number(u.port) || 1080;
    const target = String(host || 'www.google.com:443');
    const [hostname, portText] = target.split(':');
    const targetPort = Number(portText) || 443;
    const sock = net.connect({ host: u.hostname, port });
    let stage = 0;
    let buffer = Buffer.alloc(0);
    const done = (ok) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.on('error', () => done('refused'));
    sock.on('timeout', () => done('timeout'));
    sock.on('close', () => done('refused'));
    sock.on('connect', () => {
      // Greeting: one method, "no authentication".
      sock.write(Buffer.from([0x05, 0x01, 0x00]));
    });
    sock.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 0) {
        if (buffer.length < 2) return;
        if (buffer[0] !== 0x05 || buffer[1] !== 0x00) return done('refused');
        buffer = buffer.subarray(2);
        stage = 1;
        const hostBytes = Buffer.from(hostname, 'utf8');
        const request = Buffer.concat([
          Buffer.from([0x05, 0x01, 0x00, 0x03, hostBytes.length]),
          hostBytes,
          Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff]),
        ]);
        sock.write(request);
      }
      if (stage === 1) {
        if (buffer.length < 2) return;
        if (buffer[1] !== 0x00) return done('refused');
        done('ok');
      }
    });
  });
}

function checkConnect(proxy, timeoutMs, host) {
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(proxy);
    } catch {
      resolve('refused');
      return;
    }
    if (/^socks/i.test(u.protocol)) {
      resolve(checkSocks5(proxy, timeoutMs, host));
      return;
    }
    const req = http.request({
      host: u.hostname,
      port: Number(u.port) || 80,
      method: 'CONNECT',
      path: String(host || 'example.com:443'),
      timeout: timeoutMs,
      headers: (() => {
        const auth = proxyAuthHeader(u);
        const target = String(host || 'example.com:443');
        // The Host header is required for CONNECT: without it the proxy
        // answers 400 and the exit looks like it cannot tunnel.
        return {
          Host: target,
          ...(auth ? { 'Proxy-Authorization': auth } : {}),
        };
      })(),
    });
    const done = (ok) => {
      req.destroy();
      resolve(ok);
    };
    req.on('connect', (res, socket) => {
      if (socket) socket.destroy();
      done(res.statusCode === 200 ? 'ok' : 'refused');
    });
    req.on('timeout', () => done('timeout'));
    req.on('error', () => done('refused'));
    req.end();
  });
}

function checkHttpGet(proxy, timeoutMs) {
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(proxy);
    } catch {
      resolve('refused');
      return;
    }
    const headers = { Host: 'example.com' };
    const auth = proxyAuthHeader(u);
    if (auth) headers['Proxy-Authorization'] = auth;
    const req = http.request({
      host: u.hostname,
      port: Number(u.port) || 80,
      method: 'GET',
      path: 'http://example.com/',
      timeout: timeoutMs,
      headers,
    });
    const done = (ok) => {
      req.destroy();
      resolve(ok);
    };
    req.on('response', (res) => {
      res.resume();
      // 407 (auth rejected), 403 and 404 mean the exit can never serve a
      // request. Counting them as alive used to fill the pool with exits that
      // failed on every single use.
      done(res.statusCode >= 200 && res.statusCode < 400 ? 'ok' : 'refused');
    });
    req.on('timeout', () => done('timeout'));
    req.on('error', () => done('refused'));
    req.end();
  });
}

// Probes one exit and remembers what it can actually do:
//   'tunnel' - CONNECT works, it can reach https targets
//   'plain'  - only absolute-URI plain HTTP works
//   'dead'   - it does not work at all
//
// The distinction matters: google.com only serves results over https, so an
// exit that cannot tunnel is useless for Google no matter how healthy it looks.
async function checkProxy(proxy, timeoutMs, opts = {}) {
  const t = timeoutMs || intEnv('PROXY_CHECK_MS', 4000);
  const exitState = require('./exitState');
  const target = String(opts.target || '').trim();
  if (/^socks/i.test(schemeOf(proxy))) markProxyScheme(proxy, 'socks5');
  const tunnel = await checkConnect(proxy, t, target || undefined);
  if (tunnel === 'ok') {
    exitState.note(proxy, 'tunnel');
    return true;
  }
  const plain = await checkHttpGet(proxy, t);
  if (plain === 'ok') {
    exitState.note(proxy, 'plain');
    return true;
  }
  // A timeout is not a dead exit: the exit answered too late for the probe,
  // and residential exits routinely need more than the probe budget. They
  // stay in the pool as slow exits.
  if (tunnel === 'timeout' || plain === 'timeout') {
    exitState.note(proxy, 'slow');
    return true;
  }
  exitState.note(proxy, 'dead');
  return false;
}

function schemeOf(proxy) {
  try {
    return new URL(String(proxy || '')).protocol;
  } catch {
    return '';
  }
}

// Optional: only keep exits that can tunnel to the real target. This is the
// only check that separates "the proxy is up" from "the proxy can reach
// Google". Set to e.g. "www.google.com:443".
function checkTarget() {
  return String(process.env.PROXY_CHECK_TARGET || '').trim();
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  }
  const n = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: n }, worker));
  return out;
}

function shuffle(list) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

let listCache = { at: 0, list: [] };

// A feed can answer with a JSON document instead of a plain list.  The
// fetcher does that when it has something to say about each exit: it has
// opened a tunnel through the proxy, read the address the request came from
// and looked that address up, so it knows whether the exit belongs to a
// consumer network or to a hosting company.  A bare address in a list says
// nothing about that, and a datacenter exit published as a residential one
// is worse than no exit at all.
//
// The verdict is kept next to the pool instead of inside the proxy URL,
// because the URL is what gets dialled.
function parseJsonFeed(raw) {
  const text = String(raw || '').trim();
  if (!text.startsWith('{') && !text.startsWith('[')) return null;
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return null;
  }
  const entries = Array.isArray(payload)
    ? payload
    : Array.isArray(payload && payload.proxies)
      ? payload.proxies
      : null;
  if (!entries) return null;

  const list = [];
  const kinds = new Map();
  const schemes = new Map();
  const verified = [];
  for (const entry of entries) {
    const raw_line = typeof entry === 'string'
      ? entry
      : (entry.proxy_url || entry.endpoint || entry.hostport || '');
    if (!raw_line) continue;
    const proxy = normalizeProxy(raw_line);
    if (!proxy) continue;
    list.push(proxy);
    if (entry && typeof entry === 'object') {
      if (entry.residential === true) kinds.set(proxy, 'residential');
      else if (entry.residential === false) kinds.set(proxy, 'datacenter');
      const scheme = String(entry.scheme || '').toLowerCase();
      if (scheme) schemes.set(proxy, scheme);
      if (entry.google_ok === true && entry.usable !== false) verified.push(proxy);
    }
  }
  if (!list.length) return null;
  return { list, kinds, schemes, verified };
}

async function downloadList(force) {
  const ttl = intEnv('PROXY_LIST_TTL_MS', 15000);
  if (!force && listCache.list.length && Date.now() - listCache.at < ttl) {
    return listCache.list.slice();
  }
  const url = fetchUrl();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), intEnv('PROXY_FETCH_TIMEOUT_MS', 8000));
  try {
    const res = await fetch(url, { signal: ac.signal, headers: { 'user-agent': 'gsearch-renderer' } });
    if (!res.ok) throw new Error(`proxy fetch HTTP ${res.status}`);
    const raw = await res.text();
    const parsed = parseJsonFeed(raw);
    if (parsed) {
      setProxyKinds(parsed.kinds);
      setProxySchemes(parsed.schemes);
      setVerifiedProxies(parsed.verified);
      listCache = { at: Date.now(), list: parsed.list };
      return parsed.list.slice();
    }
    const list = splitPool(raw);
    setProxyKinds(new Map());
    setProxySchemes(new Map());
    setVerifiedProxies([]);
    if (list.length) listCache = { at: Date.now(), list };
    return list;
  } finally {
    clearTimeout(timer);
  }
}

async function refreshLivePool(force) {
  if (!enabled()) return livePool;
  if (inFlight && !force) return inFlight;
  inFlight = (async () => {
    try {
      const all = shuffle(await downloadList());
      state.last_fetch_ms = Date.now();
      state.fetched = all.length;
      state.error = null;

      const checkMax = Math.min(all.length, intEnv('PROXY_CHECK_MAX', 275));
      const want = Math.min(checkMax, intEnv('PROXY_LIVE_MIN', 40));
      const concurrency = intEnv('PROXY_CHECK_CONCURRENCY', 30);
      const timeoutMs = intEnv('PROXY_CHECK_MS', 4000);
      const target = checkTarget();
      const candidates = all.slice(0, checkMax);
      const alive = [];
      let checked = 0;

      await mapLimit(candidates, concurrency, async (proxy) => {
        if (alive.length >= want) return;
        checked += 1;
        if (await checkProxy(proxy, timeoutMs, { target })) alive.push(proxy);
      });

      state.checked = checked;
      if (alive.length) {
        livePool = alive;
        state.alive = alive.length;
        state.last_ok_ms = Date.now();
      } else {
        state.alive = livePool.length;
        if (!livePool.length) state.error = 'no live proxies passed check';
      }
      return livePool;
    } catch (err) {
      state.error = err.message || String(err);
      state.last_fetch_ms = Date.now();
      return livePool;
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

function startProxyFetcher() {
  if (!enabled()) return;
  refreshLivePool().catch(() => {});
  const every = intEnv('PROXY_FETCH_INTERVAL_MS', 600000);
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(() => {
    refreshLivePool().catch(() => {});
  }, every);
  if (refreshTimer.unref) refreshTimer.unref();
}

function stopProxyFetcher() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
}

function getLivePool() {
  return livePool.slice();
}

function setLivePoolForTests(list) {
  livePool = Array.isArray(list) ? list.slice() : [];
  state.alive = livePool.length;
}

function fetcherInfo() {
  return {
    enabled: enabled(),
    last_fetch_ms: state.last_fetch_ms,
    last_ok_ms: state.last_ok_ms,
    fetched: state.fetched,
    checked: state.checked,
    alive: state.alive,
    error: state.error,
  };
}

module.exports = {
  PROXY_FETCH_URL,
  checkProxy,
  checkTarget,
  checkSocks5,
  downloadList,
  parseJsonFeed,
  refreshLivePool,
  startProxyFetcher,
  stopProxyFetcher,
  getLivePool,
  setLivePoolForTests,
  fetcherInfo,
};
