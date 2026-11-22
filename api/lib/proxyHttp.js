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
const { URL } = require('url');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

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

// A plain HTTPS GET through the proxy. The redirect is never followed: the
// Location header is the answer the resolver is looking for.
async function getViaProxy(proxy, target, options = {}) {
  if (!proxy) throw new Error('no proxy');
  const timeoutMs = Math.max(1000, options.timeoutMs || 8000);
  const tu = new URL(target);
  if (tu.protocol !== 'https:') throw new Error('only https targets are supported');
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

module.exports = { getViaProxy, connectTunnel, proxyAuthHeader, UA };
