'use strict';

const fs = require('fs');
const path = require('path');

function intEnv(name, dflt) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) && v > 0 ? v : dflt;
}

const SOCKS_PORTS = new Set(['1080', '1081', '1082', '9050', '9051']);

function schemeForPort(port) {
  return SOCKS_PORTS.has(String(port)) ? 'socks5' : 'http';
}

function stripSlash(u) {
  return String(u || '').replace(/\/$/, '');
}

function toChromiumProxy(proxy) {
  if (!proxy) return null;
  const p = stripSlash(proxy);
  try {
    const u = new URL(p);
    if (/^socks/i.test(u.protocol) && (u.username || u.password)) {
      return p.replace(/^socks5h?:/i, 'http:');
    }
    return p;
  } catch {
    return p;
  }
}

// The scheme is kept as parsed. Converting an authenticated SOCKS5 entry to
// http:// here loses the scheme before anything can decide how to use it;
// Chromium cannot do SOCKS5 with credentials, but that decision belongs at
// the Chromium boundary (toChromiumProxy), not in the pool.
function normalizeProxy(s) {
  let line = String(s || '').trim();
  if (!line || line.startsWith('#')) return null;
  line = line.replace(/^proxy:/i, '');
  const schemeColon = line.match(/^(https?|socks5h?|socks4a?):\/\/([^/@:\s]+):(\d+):([^:\s]+):(.+)$/i);
  if (schemeColon) {
    return `${schemeColon[1].toLowerCase()}://${encodeURIComponent(schemeColon[4])}:${encodeURIComponent(schemeColon[5])}@${schemeColon[2]}:${schemeColon[3]}`;
  }
  if (/^(https?|socks5h?|socks4a?):\/\//i.test(line)) return stripSlash(line);
  const userAt = line.match(/^([^/@\s]+):([^@/\s]+)@([^/@:\s]+):(\d+)$/);
  if (userAt) {
    return `http://${encodeURIComponent(userAt[1])}:${encodeURIComponent(userAt[2])}@${userAt[3]}:${userAt[4]}`;
  }
  const ipAt = line.match(/^([^/@:\s]+):(\d+)@([^/@\s]+):(.+)$/);
  if (ipAt) {
    return `${schemeForPort(ipAt[2])}://${encodeURIComponent(ipAt[3])}:${encodeURIComponent(ipAt[4])}@${ipAt[1]}:${ipAt[2]}`;
  }
  if (/^[^/@:\s]+:\d+$/.test(line)) {
    const port = line.slice(line.lastIndexOf(':') + 1);
    return `${schemeForPort(port)}://${line}`;
  }
  const m = line.match(/^([^/@:\s]+):(\d+):([^:\s]+):(.+)$/);
  if (!m) return null;
  return `${schemeForPort(m[2])}://${encodeURIComponent(m[3])}:${encodeURIComponent(m[4])}@${m[1]}:${m[2]}`;
}

function altProxy(proxy) {
  const p = String(proxy || '');
  if (/^socks5h?:\/\//i.test(p)) return p.replace(/^socks5h?:/i, 'http:');
  if (/^https?:\/\//i.test(p)) {
    try {
      const u = new URL(p);
      if (u.username || u.password) return null;
    } catch {
      return null;
    }
    return p.replace(/^https?:/i, 'socks5:');
  }
  return null;
}

function chromiumProxyOk(proxy) {
  if (!proxy) return true;
  try {
    const u = new URL(proxy);
    if (/^socks/i.test(u.protocol) && (u.username || u.password)) return false;
    return true;
  } catch {
    return false;
  }
}

// Reads a newline/comma separated list of proxy URLs. Lines may be "# comment"-
// prefixed. Accepts http(s)://user:pass@host:port, host:port, or host:port:user:pass.
function splitPool(raw) {
  return String(raw || '')
    .split(/[\n,]/)
    .map(normalizeProxy)
    .filter(Boolean);
}

// Keeps only every Nth entry. Used to give each hosted API instance its own
// disjoint slice of the pool so two instances never hammer the same exit IP.
function shardPool(pool, index, total) {
  if (!total || total <= 1) return pool.slice();
  const start = ((index % total) + total) % total;
  return pool.filter((_, i) => i % total === start);
}

function filePool() {
  const candidates = [
    process.env.PROXY_POOL_FILE,
    path.join(__dirname, 'proxies.txt'),
    path.join(__dirname, '..', 'proxies.txt'),
    path.join(process.cwd(), 'proxies.txt'),
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const pool = splitPool(raw);
      if (pool.length) return pool;
    } catch {
      /* try next candidate */
    }
  }
  return [];
}

const MAX_USER_PROXIES = Math.min(10000, Math.max(1, parseInt(process.env.USER_PROXY_MAX || '10000', 10) || 10000));
let userPool = [];

function getUserProxies() {
  return userPool.slice();
}

function setUserProxies(raw) {
  const list = Array.isArray(raw) ? splitPool(raw.join('\n')) : splitPool(raw);
  const uniq = [];
  const seen = new Set();
  for (const p of list) {
    if (seen.has(p)) continue;
    seen.add(p);
    uniq.push(p);
    if (uniq.length >= MAX_USER_PROXIES) break;
  }
  userPool = uniq;
  return userPool.slice();
}

function clearUserProxies() {
  userPool = [];
}

function getProxyPool() {
  if (userPool.length) return userPool.slice();
  if (process.env.PROXY_SERVER !== undefined) {
    const one = String(process.env.PROXY_SERVER || '').trim();
    return one ? splitPool(one) : [];
  }
  const envPool = String(process.env.PROXY_POOL || '').trim();
  if (envPool) return splitPool(envPool);
  // A pool file that the operator pointed at is the pool they want, even when
  // the live feed has exits: the file holds the exits that were checked.
  const file = String(process.env.PROXY_POOL_FILE || '').trim();
  if (file) {
    const listed = filePool();
    if (listed.length) {
      markPoolKind(listed, String(process.env.PROXY_POOL_KIND || '').trim().toLowerCase());
      setFilePoolVerified(String(process.env.PROXY_POOL_VERIFIED || '') === '1');
      return listed;
    }
  }
  try {
    const { getLivePool } = require('./proxyFetch');
    const live = getLivePool();
    if (live.length) return live;
  } catch {
    /* proxyFetch not loaded yet */
  }
  return filePool();
}

// Pool for THIS instance: full list unless PROXY_SHARD_TOTAL>1, in which case
// only the shard for PROXY_SHARD_INDEX is used. Falls back to the full pool if
// the shard ends up empty so a bad config never disables proxies entirely.
function getShardPool() {
  const pool = getProxyPool();
  const total = intEnv('PROXY_SHARD_TOTAL', 1);
  if (total <= 1 || pool.length === 0) return pool;
  const index = Math.max(0, parseInt(process.env.PROXY_SHARD_INDEX || '0', 10) || 0);
  const shard = shardPool(pool, index, total);
  return shard.length ? shard : pool;
}

const googleUsed = new Set();
const googleSticky = new Map();
const STICKY_TTL_MS = 5 * 60 * 1000;

function proxyIdentity(p) {
  if (!p) return 'direct';
  try {
    const u = new URL(p);
    const port = u.port || (u.protocol === 'https:' ? '443' : '80');
    const user = u.username ? `${decodeURIComponent(u.username)}@` : '';
    return `${user}${u.hostname}:${port}`;
  } catch {
    return String(p);
  }
}

function proxyHost(p) {
  if (!p) return 'direct';
  try {
    return (new URL(p).hostname || '').toLowerCase() || 'direct';
  } catch {
    return String(p);
  }
}

function proxyLineKey(p) {
  if (!p) return 'direct';
  try {
    const u = new URL(p);
    const user = decodeURIComponent(u.username || '');
    return `${u.hostname.toLowerCase()}|${user}`;
  } catch {
    return String(p);
  }
}

function uniqueHosts(list) {
  const out = [];
  const seen = new Set();
  for (const p of Array.isArray(list) ? list : []) {
    const h = proxyLineKey(p);
    if (seen.has(h)) continue;
    seen.add(h);
    out.push(p);
  }
  return out;
}

const RESI_HOST = /resi|residential|isp\b|mobile|4g|5g|rotat|sticky|peer|soax|brightdata|oxylabs|smartproxy|iproyal|packetstream|netnut|rayobyte|luminati|geonode|proxyempire|evomi|ipidea/i;
const RESI_USER = /resi|residential|isp\b|mobile|rotat|sessid|session-|country=|city=|state=|asn=|region=/i;
const DC_HOST = /datacent|dedicated|\bdc\b|server|hetzner|ovh|digitalocean|linode|vultr|amazonaws|googleusercontent|azure|leaseweb|contabo|hostinger|squid|colo|cloud/i;
const DC_USER = /datacent|\bdc[_-]|\bdedicated\b/i;

function proxyParts(proxy) {
  try {
    const u = new URL(String(proxy || ''));
    let user = '';
    try {
      user = decodeURIComponent(u.username || '');
    } catch {
      user = u.username || '';
    }
    return { host: u.hostname || '', user };
  } catch {
    return { host: String(proxy || ''), user: '' };
  }
}

// A feed that knows what its exits are can say so: the fetcher verifies an
// endpoint and looks up the address it exits from, so it can tell a
// residential line from a datacenter one even when the name of the proxy
// says nothing.  The verdict is kept beside the pool rather than inside the
// proxy URL, because the URL is what gets dialled and anything added to it
// has to survive that.
const proxyKinds = new Map();

// A pool file holds bare addresses, so the name of the exit says nothing about
// where it exits from. The operator checked the file, so the file carries the
// kind of the exits it holds.
const fileKinds = new Map();

function markPoolKind(list, kind) {
  if (kind !== 'residential' && kind !== 'datacenter') return;
  for (const proxy of list || []) {
    if (proxy) fileKinds.set(String(proxy), kind);
  }
}

function setProxyKinds(kinds) {
  proxyKinds.clear();
  if (!kinds || typeof kinds.forEach !== 'function') return;
  kinds.forEach((kind, proxy) => {
    if (kind === 'residential' || kind === 'datacenter') proxyKinds.set(String(proxy), kind);
  });
}

function clearProxyKinds() {
  proxyKinds.clear();
}

// The scheme of an exit and the verdict of the feed that published it travel
// with the pool.  A SOCKS5 exit only speaks SOCKS5, so an exit that was
// checked with a SOCKS handshake must not be dialled as an HTTP proxy, and an
// exit the feed already verified against Google must not be probed again with
// a budget that is shorter than the exit needs.
const proxySchemes = new Map();
const verifiedProxies = new Set();

function setProxySchemes(schemes) {
  proxySchemes.clear();
  if (!schemes || typeof schemes.forEach !== 'function') return;
  schemes.forEach((scheme, proxy) => {
    const value = String(scheme || '').toLowerCase();
    if (value === 'socks5' || value === 'socks5h' || value === 'http' || value === 'https') {
      proxySchemes.set(String(proxy), value);
    }
  });
}

function clearProxySchemes() {
  proxySchemes.clear();
}

function proxyScheme(proxy) {
  if (!proxy) return null;
  return proxySchemes.get(String(proxy)) || null;
}

function markProxyScheme(proxy, scheme) {
  if (!proxy) return;
  const value = String(scheme || '').toLowerCase();
  if (value === 'socks5' || value === 'socks5h' || value === 'http' || value === 'https') {
    proxySchemes.set(String(proxy), value);
  }
}

function isSocksProxy(proxy) {
  const scheme = proxyScheme(proxy);
  return !!scheme && scheme.startsWith('socks');
}

function setVerifiedProxies(list) {
  verifiedProxies.clear();
  const items = Array.isArray(list) ? list : [];
  for (const proxy of items) {
    if (proxy) verifiedProxies.add(String(proxy));
  }
}

function clearVerifiedProxies() {
  verifiedProxies.clear();
}

// A pool file that the operator checked holds exits that were verified
// against Google, so the renderer does not spend a probe on them again.
let filePoolVerified = false;

function setFilePoolVerified(value) {
  filePoolVerified = !!value;
}

function isVerifiedProxy(proxy) {
  if (!proxy) return false;
  if (filePoolVerified && fileKinds.has(String(proxy))) return true;
  return verifiedProxies.has(String(proxy));
}

function classifyProxy(proxy) {
  if (!proxy) return 'direct';
  const known = proxyKinds.get(String(proxy)) || fileKinds.get(String(proxy));
  if (known) return known;
  const { host, user } = proxyParts(proxy);
  if (RESI_HOST.test(host) || RESI_USER.test(user)) return 'residential';
  if (DC_HOST.test(host) || DC_USER.test(user)) return 'datacenter';
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return 'datacenter';
  return 'unknown';
}

function isResidential(proxy) {
  return classifyProxy(proxy) === 'residential';
}

function partitionPool(pool) {
  const residential = [];
  const unknown = [];
  const datacenter = [];
  for (const p of Array.isArray(pool) ? pool : []) {
    if (!p) continue;
    const kind = classifyProxy(p);
    if (kind === 'residential') residential.push(p);
    else if (kind === 'unknown') unknown.push(p);
    else datacenter.push(p);
  }
  return { residential, unknown, datacenter };
}

function googleProxyPool(pool) {
  const { residential, unknown, datacenter } = partitionPool(pool);
  if (residential.length) return residential.concat(unknown);
  return unknown.concat(datacenter);
}

function otherProxyPool(pool) {
  const { residential, unknown, datacenter } = partitionPool(pool);
  return datacenter.concat(unknown, residential);
}

function takeGoogleProxy(pool, exclude, prefer) {
  const skip = exclude instanceof Set ? exclude : new Set();
  const list = (Array.isArray(pool) ? pool : []).filter(Boolean);
  if (!list.length) return null;
  const preferred = new Set((Array.isArray(prefer) ? prefer : []).map((p) => proxyIdentity(p)));
  const pickFrom = (candidates) => {
    if (!candidates.length) return null;
    let unused = candidates.filter((p) => {
      const id = proxyIdentity(p);
      return !googleUsed.has(id) && !skip.has(id);
    });
    if (!unused.length) {
      unused = candidates.filter((p) => !skip.has(proxyIdentity(p)));
      if (!unused.length) {
        googleUsed.clear();
        unused = candidates.slice();
      }
    }
    if (!unused.length) return null;
    const pick = unused[Math.floor(Math.random() * unused.length)];
    googleUsed.add(proxyIdentity(pick));
    return pick;
  };
  const good = list.filter((p) => preferred.has(proxyIdentity(p)));
  const rest = list.filter((p) => !preferred.has(proxyIdentity(p)));
  return pickFrom(good) || pickFrom(rest);
}

function peekStickyGoogleProxy(key) {
  const k = String(key || '');
  if (!k) return null;
  const hit = googleSticky.get(k);
  if (hit && Date.now() - hit.at < STICKY_TTL_MS) return hit.proxy;
  if (hit) googleSticky.delete(k);
  return null;
}

function takeStickyGoogleProxy(key, pool) {
  const peek = peekStickyGoogleProxy(key);
  if (peek) return peek;
  return takeGoogleProxy(pool);
}

function setStickyGoogleProxy(key, proxy) {
  const k = String(key || '');
  if (!k || !proxy) return;
  googleSticky.set(k, { proxy, at: Date.now() });
}

function dropStickyGoogleProxy(key) {
  const k = String(key || '');
  if (k) googleSticky.delete(k);
}

function googleUsedCount() {
  return googleUsed.size;
}

function resetGoogleUsed() {
  googleUsed.clear();
  googleSticky.clear();
}

function poolInfo() {
  const pool = getProxyPool();
  const shard = getShardPool();
  const total = intEnv('PROXY_SHARD_TOTAL', 1);
  const index = Math.max(0, parseInt(process.env.PROXY_SHARD_INDEX || '0', 10) || 0);
  let fetcher = null;
  try {
    const raw = require('./proxyFetch').fetcherInfo();
    fetcher = {
      enabled: !!raw.enabled,
      alive: raw.alive || 0,
      last_ok_ms: raw.last_ok_ms || 0,
      error: raw.error || null,
    };
  } catch {
    /* ignore */
  }
  let source = 'none';
  if (userPool.length) source = 'user';
  else if (process.env.PROXY_SERVER !== undefined) source = String(process.env.PROXY_SERVER || '').trim() ? 'env' : 'none';
  else if (String(process.env.PROXY_POOL || '').trim()) source = 'env';
  else if (filePool().length) source = 'file';
  else if (fetcher && fetcher.alive) source = 'live';
  return {
    pool_size: pool.length,
    shard_total: total,
    shard_index: index,
    shard_size: shard.length,
    proxies_available: shard.length,
    source,
    kinds: (() => {
      const k = partitionPool(shard);
      return {
        residential: k.residential.length,
        datacenter: k.datacenter.length,
        unknown: k.unknown.length,
      };
    })(),
    fetcher,
  };
}

module.exports = {
  splitPool,
  shardPool,
  getProxyPool,
  getShardPool,
  poolInfo,
  intEnv,
  normalizeProxy,
  getUserProxies,
  setUserProxies,
  clearUserProxies,
  MAX_USER_PROXIES,
  altProxy,
  chromiumProxyOk,
  toChromiumProxy,
  SOCKS_PORTS,
  proxyIdentity,
  proxyHost,
  proxyLineKey,
  uniqueHosts,
  takeGoogleProxy,
  takeStickyGoogleProxy,
  peekStickyGoogleProxy,
  setStickyGoogleProxy,
  dropStickyGoogleProxy,
  googleUsedCount,
  resetGoogleUsed,
  classifyProxy,
  isResidential,
  partitionPool,
  googleProxyPool,
  otherProxyPool,
  setProxyKinds,
  markPoolKind,
  clearProxyKinds,
  setProxySchemes,
  clearProxySchemes,
  proxyScheme,
  markProxyScheme,
  isSocksProxy,
  setVerifiedProxies,
  setFilePoolVerified,
  clearVerifiedProxies,
  isVerifiedProxy,
};
