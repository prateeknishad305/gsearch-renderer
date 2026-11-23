'use strict';

const os = require('os');

function intEnv(name, dflt) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) && v > 0 ? v : dflt;
}

// Every race entry is a full browser render on a proxy, so the width has to
// match the number of cores: more parallel renders than cores only makes every
// one of them slower and blows the request deadline.
function cpuCount() {
  try {
    return Math.max(1, os.cpus().length);
  } catch {
    return 2;
  }
}

function raceWidth() {
  // One render more than the cores keeps every core busy while the losers of
  // the race are cancelled. The width stays small: every entry is a full
  // browser render and too many of them slow each other down.
  const dflt = Math.max(1, Math.min(4, cpuCount() + 1));
  return Math.min(16, Math.max(1, intEnv('PROXY_RACE', dflt)));
}

function batches(list, size) {
  const n = Math.max(1, size || 1);
  const out = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
}

function firstOk(fns) {
  if (!fns.length) return Promise.reject(new Error('no attempts'));
  return new Promise((resolve, reject) => {
    let pending = fns.length;
    let done = false;
    let lastErr = null;
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    for (const fn of fns) {
      Promise.resolve()
        .then(() => fn(ac && ac.signal))
        .then((val) => {
          if (done) return;
          done = true;
          if (ac) ac.abort();
          resolve(val);
        })
        .catch((err) => {
          lastErr = err;
          pending -= 1;
          if (!done && pending <= 0) reject(lastErr);
        });
    }
  });
}

module.exports = { raceWidth, batches, firstOk, intEnv };
