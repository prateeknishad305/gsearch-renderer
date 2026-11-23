'use strict';

const { proxyKey, intEnv } = require('./google');

const locks = new Map();

// The render of a search page and the background resolution of a redirect
// share the same exits but not the same job: a redirect resolution must not
// keep an exit away from the request that waits for it.
function lockKey(proxy, ns) {
  return `${ns || 'render'}|${proxyKey(proxy)}`;
}

function maxPerIp() {
  return Math.max(1, intEnv('GOOGLE_NAV_PER_IP', 1));
}

function acquire(proxy, ns) {
  const k = lockKey(proxy, ns);
  return new Promise((resolve) => {
    const go = () => {
      const s = locks.get(k) || { n: 0, wait: [] };
      if (s.n < maxPerIp()) {
        s.n += 1;
        locks.set(k, s);
        resolve({
          key: k,
          release() {
            s.n = Math.max(0, s.n - 1);
            const next = s.wait.shift();
            if (next) next();
            else if (s.n === 0 && s.wait.length === 0) locks.delete(k);
          },
        });
        return;
      }
      s.wait.push(go);
      locks.set(k, s);
    };
    go();
  });
}

// Takes the lock only when it is free within the timeout. The background
// worker uses it: it must not line up behind a render for minutes and it must
// not block the exit for good when it gives up.
function tryAcquire(proxy, timeoutMs, ns) {
  const k = lockKey(proxy, ns);
  const s = locks.get(k) || { n: 0, wait: [] };
  const take = () => {
    s.n += 1;
    locks.set(k, s);
    return {
      key: k,
      release() {
        s.n = Math.max(0, s.n - 1);
        const next = s.wait.shift();
        if (next) next();
        else if (s.n === 0 && s.wait.length === 0) locks.delete(k);
      },
    };
  };
  if (s.n < maxPerIp()) return Promise.resolve(take());
  // No room and no patience: the caller asks another exit instead of waiting.
  if (!(timeoutMs > 0)) return Promise.resolve(null);
  return new Promise((resolve) => {
    let taken = false;
    const timer = setTimeout(() => {
      if (taken) return;
      const entry = locks.get(k);
      if (entry) {
        const i = entry.wait.indexOf(go);
        if (i >= 0) entry.wait.splice(i, 1);
        if (entry.n === 0 && entry.wait.length === 0) locks.delete(k);
      }
      resolve(null);
    }, timeoutMs);
    if (timer.unref) timer.unref();
    const go = () => {
      if (taken) return;
      taken = true;
      clearTimeout(timer);
      resolve(take());
    };
    s.wait.push(go);
    locks.set(k, s);
  });
}

function stats() {
  const out = {};
  for (const [k, s] of locks.entries()) {
    const i = k.indexOf('|');
    const ns = i >= 0 ? k.slice(0, i) : 'render';
    const p = i >= 0 ? k.slice(i + 1) : k;
    out[ns === 'render' ? p : `${ns}:${p}`] = { active: s.n, queued: s.wait.length };
  }
  return out;
}

module.exports = { acquire, tryAcquire, stats, maxPerIp };
