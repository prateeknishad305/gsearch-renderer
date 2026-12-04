'use strict';

const { names } = require('./lib/engines');
const { poolInfo } = require('./lib/proxyPool');
const { stats: browserStats } = require('./lib/browserPool');
const { getCache } = require('./lib/cache');
const { runtimeInfo } = require('./lib/chromium');
const { send, cors } = require('./lib/http');
const { getCamoufoxPath } = require('./lib/browser');
const fs = require('fs');

let camoufoxConnected = null;
let camoufoxCheckTime = 0;
const CAMOUFOX_CHECK_TTL = 30000;

async function checkCamoufox() {
  const now = Date.now();
  if (camoufoxConnected !== null && now - camoufoxCheckTime < CAMOUFOX_CHECK_TTL) {
    return camoufoxConnected;
  }
  const camoufoxPath = getCamoufoxPath();
  if (!camoufoxPath || !fs.existsSync(camoufoxPath)) {
    camoufoxConnected = false;
    camoufoxCheckTime = now;
    return false;
  }
  try {
    const { launchBrowser } = require('./lib/browser');
    const browser = await launchBrowser({ browser: 'camoufox' });
    const version = await browser.version();
    await browser.close().catch(() => {});
    camoufoxConnected = { connected: true, version, path: camoufoxPath };
  } catch (e) {
    camoufoxConnected = { connected: false, error: e.message, path: camoufoxPath };
  }
  camoufoxCheckTime = now;
  return camoufoxConnected;
}

// GET /api/health - cheap liveness/rotation introspection for load balancers
// and for the operator to confirm which proxy shard an instance owns.
module.exports = async (req, res) => {
  if (req.method === 'OPTIONS') {
    cors(res);
    return res.status(204).end();
  }
  if (req.method !== 'GET') {
    return send(res, { error: 'Method not allowed', http_status: 405 });
  }
  const camoufox = await checkCamoufox();
  return send(res, {
    service: 'gsearch-renderer',
    ok: true,
    uptime_s: Math.round(process.uptime()),
    node: process.version,
    runtime: runtimeInfo(),
    engines: names(),
    // What this environment can actually do, as measured.
    environment: require('./lib/capability').summary(),
    pool: poolInfo(),
    browsers: require('./lib/browserFlavor').listFlavors(),
    browser: browserStats(),
    cache: getCache().stats(),
    camoufox,
    features: {
      lite_fast: String(process.env.LITE_FAST || '1') !== '0',
      browser_reuse: String(process.env.BROWSER_REUSE || '1') !== '0',
      browser_always_on: browserStats().always_on,
      serper_render: String(process.env.SERPER_RENDER || '0') === '1',
      cache: true,
      engine_fallback: true,
      auto_fallback: String(process.env.AUTO_FALLBACK || '1') !== '0',
      internetdb: String(process.env.INTERNETDB || '1') !== '0',
      filter_social: String(process.env.FILTER_SOCIAL || '1') !== '0',
      filter_dev: String(process.env.FILTER_DEV || '0') === '1',
      dork_mode: true,
      pagination: true,
      batch: true,
      proxy_fetch: String(process.env.PROXY_FETCH || '1') !== '0',
      user_proxies: true,
      crawl: true,
      merge: true,
      circuit: true,
      lite_engines: true,
      google_fixes: require('./lib/google').FIXES.length,
      google_udm: String(process.env.GOOGLE_UDM || '0') === '1',
      google_sticky: String(process.env.GOOGLE_STICKY || '1') !== '0',
      google_cse: require('./lib/googleCse').configured(),
      proxy_kind: true,
      browser_flavor: true,
      proxy_race: Math.min(16, Math.max(1, parseInt(process.env.PROXY_RACE || '4', 10) || 4)),
      chrome_fetch: String(process.env.CHROME_FETCH || '1') !== '0',
      batch_concurrency: Math.min(16, Math.max(1, parseInt(process.env.BATCH_CONCURRENCY || '6', 10) || 6)),
    },
  });
};

module.exports.config = { maxDuration: 10, memory: 512 };
