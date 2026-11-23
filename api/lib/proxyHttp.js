'use strict';

// Plain HTTP client that speaks to an HTTP proxy directly.
//
// The browser based resolver needs a free browser slot for every redirect it
// follows. The redirect endpoint itself is a plain GET that answers with a 302
// and the destination in the Location header, so it can be asked without a
// browser. That is what this module is for: it keeps the background work off
// the browser pool, which is the scarce resource of the renderer.

const http = require('http');
const https = require('https');
const tls = require('tls');
const { URL } = require('url');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function intEnv(name, dflt) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) && v > 0 ? v : dflt;
}

const MAX_TUNNEL_AGENTS = intEnv('PROXY_TUNNEL_MAX', 32);

function proxyAuthHeader(u) {
  if (!u.username && !u.password) return '';
  const user = decodeURIComponent(u.username || '');
  const pass = decodeURIComponent(u.password || '');
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

// Opens a tunnel to the target through the proxy. The Host header is not
// optional for CONNECT: proxies that answer 400 without it never reach the
// target, which made the pool believe that working exits cannot tunnel.
function connectTunnel(proxy, targetHost, timeoutMs) {
  return new Promise((resolve, reject) => {
    let pu;
    try {
      pu = new URL(proxy);
    } catch (err) {
      reject(new Error(`bad proxy url: ${err.message}`));
      return;
    }
    const port = Number(pu.port) || (pu.protocol === 'https:' ? 443 : 80);
    const auth = proxyAuthHeader(pu);
    const req = http.request({
      host: pu.hostname,
      port,
      method: 'CONNECT',
      path: `${targetHost}:443`,
      timeout: timeoutMs,
      headers: {
        Host: `${targetHost}:443`,
        ...(auth ? { 'Proxy-Authorization': auth } : {}),
      },
    });
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      fn(value);
    };
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        finish(reject, new Error(`proxy connect failed: HTTP ${res.statusCode}`));
        return;
      }
      finish(resolve, socket);
    });
    req.on('response', (res) => {
      res.resume();
      finish(reject, new Error(`proxy connect failed: HTTP ${res.statusCode}`));
    });
    req.on('timeout', () => {
      req.destroy();
      finish(reject, new Error('proxy connect timeout'));
    });
    req.on('error', (err) => finish(reject, err));
    req.end();
  });
}

// Keeps one tunnel per exit and host. The redirect endpoint is asked many
// times for the same host, and a tunnel that is opened again for every single
// link costs the full connect and handshake each time. A tunnel that stays
// open answers the next link in a fraction of that time, and it is also the
// tunnel that Google answers with a redirect instead of a challenge.
class TunnelAgent extends https.Agent {
  constructor(proxy, timeoutMs) {
    super({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 1 });
    this.proxy = proxy;
    this.timeoutMs = timeoutMs || 8000;
  }

  createConnection(options, callback) {
    const host = options.servername || options.host;
    connectTunnel(this.proxy, host, this.timeoutMs)
      .then((raw) => {
        const socket = tls.connect({ socket: raw, servername: host, ALPNProtocols: ['http/1.1'] });
        socket.once('secureConnect', () => callback(null, socket));
        socket.once('error', (err) => callback(err));
      })
      .catch((err) => callback(err));
  }
}

const tunnelAgents = new Map();

function agentKey(proxy, host) {
  return `${proxy}|${host}`;
}

// The tunnel of an exit, opened once and kept for the next request.
function tunnelAgentFor(proxy, host, options = {}) {
  if (!proxy) return null;
  const key = agentKey(proxy, host);
  let entry = tunnelAgents.get(key);
  if (!entry) {
    const agent = new TunnelAgent(proxy, options.timeoutMs || 8000);
    if (typeof agent.unref === 'function') agent.unref();
    entry = { agent, at: Date.now() };
    tunnelAgents.set(key, entry);
    if (tunnelAgents.size > MAX_TUNNEL_AGENTS) {
      let oldestKey = null;
      let oldestAt = Infinity;
      for (const [k, v] of tunnelAgents) {
        if (v.at < oldestAt) {
          oldestAt = v.at;
          oldestKey = k;
        }
      }
      if (oldestKey && oldestKey !== key) {
        const old = tunnelAgents.get(oldestKey);
        tunnelAgents.delete(oldestKey);
        old.agent.destroy();
      }
    }
  } else {
    entry.at = Date.now();
  }
  return entry.agent;
}

// Opens the tunnels of the exits before the links are known. The handshake is
// paid while the page is still rendering, so the first redirect of a wave is
// answered as fast as the ones that follow it.
async function prewarmTunnels(proxies, host = 'www.google.com', options = {}) {
  const list = (Array.isArray(proxies) ? proxies : []).filter(Boolean);
  const count = Math.min(list.length, Number.isFinite(options.count) ? options.count : list.length);
  const timeoutMs = options.timeoutMs || 6000;
  await Promise.all(
    list.slice(0, count).map(async (proxy) => {
      try {
        const agent = tunnelAgentFor(proxy, host, { timeoutMs });
        await requestViaAgent(agent, new URL(`https://${host}${options.path || '/generate_204'}`), {
          timeoutMs,
          method: 'GET',
        });
      } catch {
        /* the exit is not usable, the caller will pick another one */
      }
    })
  );
}

function closeTunnelAgents() {
  for (const entry of tunnelAgents.values()) entry.agent.destroy();
  tunnelAgents.clear();
}

// A plain HTTPS GET over an open tunnel. The response is read completely, the
// redirect is never followed: the Location header is the answer.
function requestViaAgent(agent, tu, options = {}) {
  const timeoutMs = Math.max(250, options.timeoutMs || 8000);
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        agent,
        servername: tu.hostname,
        host: tu.hostname,
        port: 443,
        path: `${tu.pathname || '/'}${tu.search || ''}`,
        method: options.method || 'GET',
        timeout: timeoutMs,
        headers: {
          Host: tu.host,
          'User-Agent': options.userAgent || UA,
          Accept: options.accept || '*/*',
          ...(options.headers || {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers || {},
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.end();
  });
}

// A plain HTTPS GET through the proxy. The redirect is never followed: the
// Location header is the answer the resolver is looking for.
async function getViaProxy(proxy, target, options = {}) {
  if (!proxy) throw new Error('no proxy');
  const timeoutMs = Math.max(250, options.timeoutMs || 8000);
  const tu = new URL(target);
  if (tu.protocol !== 'https:') throw new Error('only https targets are supported');
  if (options.agent) return requestViaAgent(options.agent, tu, { ...options, timeoutMs });
  const socket = await connectTunnel(proxy, tu.hostname, timeoutMs);
  try {
    return await new Promise((resolve, reject) => {
      const req = https.request(
        {
          socket,
          agent: false,
          servername: tu.hostname,
          host: tu.hostname,
          port: 443,
          path: `${tu.pathname || '/'}${tu.search || ''}`,
          method: options.method || 'GET',
          timeout: timeoutMs,
          headers: {
            Host: tu.host,
            'User-Agent': options.userAgent || UA,
            Accept: options.accept || '*/*',
            ...(options.headers || {}),
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            resolve({
              status: res.statusCode || 0,
              headers: res.headers || {},
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        }
      );
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error('request timeout')));
      req.end();
    });
  } finally {
    socket.destroy();
  }
}

module.exports = {
  getViaProxy,
  connectTunnel,
  proxyAuthHeader,
  UA,
  tunnelAgentFor,
  prewarmTunnels,
  closeTunnelAgents,
  requestViaAgent,
};
