'use strict';

const fs = require('fs');

const { chromiumArgs } = require('./google');

const SYSTEM_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-software-rasterizer',
  '--mute-audio',
  '--hide-scrollbars',
  '--disable-extensions',
  '--no-first-run',
  ...chromiumArgs(),
];

const SYSTEM_CANDIDATES = [
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome-unstable',
  '/opt/google/chrome/chrome',
  '/snap/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

// Termux keeps its packages under its own prefix, so the Android build has
// no /usr/bin/chromium.  The prefix is only known at runtime, so it is read
// from the environment rather than baked in.
function termuxChromium() {
  const prefix = String(process.env.PREFIX || '').trim();
  if (!prefix) return null;
  return existingPath(`${prefix}/bin/chromium`);
}

let chromiumMod = null;
let cachedLaunch = null;

function existingPath(p) {
  if (!p) return null;
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return p;
  } catch {
    try {
      fs.accessSync(p, fs.constants.F_OK);
      return p;
    } catch {
      return null;
    }
  }
}

function extraArgs() {
  return String(process.env.CHROMIUM_ARGS || '')
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// Termux runs Chromium without the Linux namespaces it expects, so the
// process model has to be flattened there.  It is detected from the
// environment rather than from the platform, because the same image is also
// used on Linux hosts where the default process model is the right one.
function isTermux() {
  const prefix = String(process.env.PREFIX || '').trim();
  if (!prefix) return false;
  return prefix.includes('com.termux') || fs.existsSync('/data/data/com.termux');
}

function termuxArgs() {
  if (!isTermux()) return [];
  return ['--single-process', '--no-zygote'];
}

function isServerless() {
  return !!(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.AWS_EXECUTION_ENV);
}

const SERVERLESS_ARGS = [
  '--single-process',
  '--no-zygote',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-gpu-compositing',
  '--disable-software-rasterizer',
  '--disable-extensions',
  '--disable-background-networking',
  '--disable-sync',
  '--disable-translate',
  '--mute-audio',
  '--hide-scrollbars',
  '--no-first-run',
  '--renderer-process-limit=1',
  '--js-flags=--max-old-space-size=192',
  '--disable-features=TranslateUI,IsolateOrigins,site-per-process,AudioServiceOutOfProcess,MediaRouter',
];

function mergeArgs(base, extra) {
  const seen = new Set();
  const out = [];
  for (const a of [...(base || []), ...(extra || [])]) {
    if (!a || seen.has(a)) continue;
    seen.add(a);
    out.push(a);
  }
  return out;
}

function findSystemChromium() {
  const fromEnv =
    existingPath(process.env.CHROMIUM_PATH) ||
    existingPath(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) ||
    existingPath(process.env.PUPPETEER_EXECUTABLE_PATH);
  if (fromEnv) return fromEnv;
  for (const candidate of SYSTEM_CANDIDATES) {
    const hit = existingPath(candidate);
    if (hit) return hit;
  }
  return termuxChromium();
}

function detectPlatform() {
  if (process.env.VERCEL) return 'vercel';
  if (process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_SERVICE_ID) return 'railway';
  if (process.env.RENDER) return 'render';
  if (process.env.FLY_APP_NAME) return 'fly';
  if (isTermux()) return 'termux';
  if (fs.existsSync('/.dockerenv')) return 'docker';
  return 'local';
}

function requestedSource() {
  const raw = String(process.env.CHROMIUM_SOURCE || 'auto').toLowerCase().trim();
  if (raw === 'sparticuz' || raw === 'system') return raw;
  return 'auto';
}

function chooseSource(systemPath) {
  const requested = requestedSource();
  if (requested === 'sparticuz') return 'sparticuz';
  if (requested === 'system') return 'system';
  if (process.env.VERCEL) return 'sparticuz';
  if (systemPath) return 'system';
  return 'sparticuz';
}

async function loadSparticuz() {
  if (!chromiumMod) {
    const mod = await import('@sparticuz/chromium');
    chromiumMod = mod.default || mod;
  }
  return chromiumMod;
}

async function resolveLaunch() {
  if (cachedLaunch && cachedLaunch.executablePath) return cachedLaunch;

  const systemPath = findSystemChromium();
  const source = chooseSource(systemPath);

  if (source === 'system') {
    if (!systemPath) {
      const err = new Error(
        'CHROMIUM_SOURCE=system but no Chromium binary was found. Set CHROMIUM_PATH or install Chromium/Chrome.'
      );
      err.code = 'NO_CHROMIUM';
      throw err;
    }
    cachedLaunch = {
      source: 'system',
      executablePath: systemPath,
      args: mergeArgs(SYSTEM_ARGS, [...termuxArgs(), ...(isServerless() ? SERVERLESS_ARGS : []), ...extraArgs()]),
      platform: detectPlatform(),
    };
    return cachedLaunch;
  }

  const chromiumBin = await loadSparticuz();
  try {
    if (typeof chromiumBin.setGraphicsMode === 'function') chromiumBin.setGraphicsMode(false);
    else chromiumBin.setGraphicsMode = false;
  } catch {
    /* older @sparticuz/chromium */
  }
  cachedLaunch = {
    source: 'sparticuz',
    executablePath: await chromiumBin.executablePath(),
    args: mergeArgs(chromiumBin.args || [], [...(isServerless() ? SERVERLESS_ARGS : []), ...extraArgs()]),
    platform: detectPlatform(),
  };
  return cachedLaunch;
}

function runtimeInfo() {
  const systemPath = findSystemChromium();
  const source = cachedLaunch ? cachedLaunch.source : chooseSource(systemPath);
  return {
    platform: detectPlatform(),
    chromium_source: source,
    chromium_path: (cachedLaunch && cachedLaunch.executablePath) || systemPath || null,
    serverless: isServerless(),
  };
}

function resetLaunchCache() {
  cachedLaunch = null;
}

module.exports = {
  findSystemChromium,
  resolveLaunch,
  runtimeInfo,
  detectPlatform,
  chooseSource,
  isServerless,
  isTermux,
  mergeArgs,
  resetLaunchCache,
  SYSTEM_ARGS,
  SERVERLESS_ARGS,
};
