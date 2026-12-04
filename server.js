'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { URL } = require('url');

(function loadDotEnv() {
  let raw;
  try {
    raw = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
  } catch {
    return;
  }
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i < 1) continue;
    const key = t.slice(0, i).trim();
    if (process.env[key] !== undefined) continue;
    let val = t.slice(i + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
})();

const { closeAll, warmup } = require('./api/lib/browserPool');
const capability = require('./api/lib/capability');
const { detectPlatform } = require('./api/lib/chromium');
const { startProxyFetcher, stopProxyFetcher } = require('./api/lib/proxyFetch');

const searchHandler = require('./api/search');
const batchHandler = require('./api/batch');
const healthHandler = require('./api/health');
const crawlHandler = require('./api/crawl');
const proxiesHandler = require('./api/proxies');
const enginesHandler = require('./api/engines');
const statsHandler = require('./api/stats');
const serperHandler = require('./api/serper');
const shodanIpHandler = require('./api/shodanIp');
const cacheHandler = require('./api/cache');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const BODY_LIMIT = Math.max(1024, parseInt(process.env.BODY_LIMIT || '1048576', 10) || 1048576);

function parseQuery(searchParams) {
  const query = {};
  for (const [key, value] of searchParams.entries()) {
    if (query[key] === undefined) query[key] = value;
    else if (Array.isArray(query[key])) query[key].push(value);
    else query[key] = [query[key], value];
  }
  return query;
}

function wrapRes(res) {
  res.status = function status(code) {
    res.statusCode = code;
    return res;
  };
  res.json = function json(body) {
    if (!res.headersSent) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
    }
    res.end(JSON.stringify(body));
    return res;
  };
  return res;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        const err = new Error('Request body too large');
        err.code = 'BODY_TOO_LARGE';
        req.destroy();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) {
        resolve(undefined);
        return;
      }
      const ctype = String(req.headers['content-type'] || '');
      if (ctype.includes('application/json')) {
        try {
          resolve(JSON.parse(raw));
        } catch {
          const err = new Error('Invalid JSON body');
          err.code = 'INVALID_JSON';
          reject(err);
        }
        return;
      }
      resolve(raw);
    });
    req.on('error', reject);
  });
}

function route(pathname, method) {
  const path = pathname.replace(/\/+$/, '') || '/';
  const m = String(method || 'GET').toUpperCase();
  if (
    (path === '/search' || path === '/api/serper' || path === '/serper' || path === '/api/google/search') &&
    (m === 'POST' || m === 'PUT')
  ) {
    return serperHandler;
  }
  if (path === '/api/serper' || path === '/serper') return serperHandler;
  if (path === '/' || path === '/api/search' || path === '/search') return searchHandler;
  if (path === '/api/batch' || path === '/batch') return batchHandler;
  if (path === '/api/health' || path === '/health') return healthHandler;
  if (path === '/api/crawl' || path === '/crawl') return crawlHandler;
  if (path === '/api/proxies' || path === '/proxies') return proxiesHandler;
  if (path === '/api/engines' || path === '/engines') return enginesHandler;
  if (path === '/api/shodan/ip' || path === '/shodan/ip') return shodanIpHandler;
  if (path === '/api/stats' || path === '/stats') return statsHandler;
  if (path === '/api/cache' || path === '/cache') return cacheHandler;
  return null;
}

async function handle(req, res) {
  wrapRes(res);
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  req.query = parseQuery(url.searchParams);

  const handler = route(url.pathname, req.method);
  if (!handler) {
    res.status(404).json({
      success: false,
      error: 'Not found',
      usage: {
        search: 'GET /api/search?q=<query>&engine=<name>',
        serper: 'POST /search  { "q": "<query>", "gl": "us", "hl": "en", "num": 10 }',
        batch: 'POST /api/batch',
        crawl: 'GET /api/crawl?url=<https://example.com>',
        proxies: 'GET|POST|DELETE /api/proxies',
        engines: 'GET /api/engines',
        shodan_ip: 'GET /api/shodan/ip?ips=1.2.3.4,5.6.7.8',
        stats: 'GET /api/stats',
        cache: 'GET|DELETE /api/cache',
        health: 'GET /api/health',
      },
    });
    return;
  }

  if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
    try {
      req.body = await readBody(req);
    } catch (err) {
      if (err && err.code === 'BODY_TOO_LARGE') {
        res.status(413).json({ error: err.message, http_status: 413 });
        return;
      }
      res.status(400).json({ error: err.message || 'Invalid request body', http_status: 400 });
      return;
    }
  } else {
    req.body = undefined;
  }

  await handler(req, res);
}

const server = http.createServer((req, res) => {
  if (req.socket) req.socket.setTimeout(0);
  Promise.resolve(handle(req, res)).catch((err) => {
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ success: false, error: err.message || 'Internal error' }));
    } else {
      res.end();
    }
  });
});

server.keepAliveTimeout = 75000;
// The Google engines need a browser render plus the resolution of the
// encrypted links, which can take more than a minute.
server.headersTimeout = 120000;
server.requestTimeout = 0;
server.timeout = 0;
server.maxConnections = Math.max(32, parseInt(process.env.HTTP_MAX_CONNECTIONS || '64', 10) || 64);
server.on('clientError', (err, socket) => {
  try {
    if (socket && !socket.destroyed) socket.destroy();
  } catch {
    /* ignore */
  }
});

function shutdown(signal) {
  console.log(`[gsearch-renderer] ${signal} received, shutting down`);
  stopProxyFetcher();
  server.close(() => {
    closeAll()
      .catch(() => {})
      .finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10000).unref();
}

function listen() {
  process.on('uncaughtException', (err) => {
    console.error('[gsearch-renderer] uncaughtException:', err && (err.stack || err.message || err));
  });
  process.on('unhandledRejection', (err) => {
    console.error('[gsearch-renderer] unhandledRejection:', err && (err.stack || err.message || err));
  });
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  startProxyFetcher();
  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      console.error('[gsearch-renderer] port in use, exiting extra instance');
      process.exit(0);
    }
    console.error('[gsearch-renderer] server error:', err && (err.code || err.message));
  });
  server.listen({ port: PORT, host: HOST, backlog: 511 }, () => {
    console.log(`[gsearch-renderer] listening on http://${HOST}:${PORT} (${detectPlatform()})`);
    warmup()
      .then((ok) => {
        console.log(`[gsearch-renderer] chromium warmup ${ok ? 'ready' : 'failed'}`);
        // Measure what this environment can do, so the request path can order
        // the chain and size the budget for the sandbox it runs in.
        capability.noteChromium(ok);
        capability.refreshInBackground().then((profile) => {
          if (!profile) return;
          const working = capability.workingEngines();
          console.log(
            `[gsearch-renderer] environment google=${profile.google.mode} ` +
              `engines=${working.length ? working.join(',') : 'none'} ` +
              `exits=${profile.pool.total} (res ${profile.pool.residential}, dc ${profile.pool.datacenter})`,
          );
        });
      })
      .catch((err) => console.error('[gsearch-renderer] chromium warmup error:', err && err.message));
  });
  return server;
}

if (require.main === module) listen();

module.exports = { server, handle, route, parseQuery, wrapRes, listen };
