'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { PROXY_FETCH_URL, getLivePool, setLivePoolForTests, fetcherInfo, parseJsonFeed } = require('../api/lib/proxyFetch');
const {
  getProxyPool,
  splitPool,
  setUserProxies,
  clearUserProxies,
  classifyProxy,
  setProxyKinds,
  clearProxyKinds,
  setProxySchemes,
  clearProxySchemes,
  proxyScheme,
  isSocksProxy,
  setVerifiedProxies,
  clearVerifiedProxies,
  isVerifiedProxy,
} = require('../api/lib/proxyPool');

after(() => {
  setLivePoolForTests([]);
  clearUserProxies();
  clearProxySchemes();
  clearVerifiedProxies();
});

test('hardcoded proxy fetcher URL is internal only', () => {
  assert.equal(PROXY_FETCH_URL, 'https://etherealproxyfetch.onrender.com/live.txt');
  assert.equal(fetcherInfo().url, undefined);
  assert.equal(typeof fetcherInfo().alive, 'number');
});

test('getProxyPool uses checked live list when PROXY_POOL is unset', () => {
  const prev = process.env.PROXY_POOL;
  delete process.env.PROXY_POOL;
  const live = ['http://user:pass@1.2.3.4:8081', 'http://user:pass@5.6.7.8:8081'];
  setLivePoolForTests(live);
  assert.deepEqual(getProxyPool(), live);
  assert.deepEqual(getLivePool(), live);
  if (prev === undefined) delete process.env.PROXY_POOL;
  else process.env.PROXY_POOL = prev;
  setLivePoolForTests([]);
});

test('PROXY_POOL env still wins over live list', () => {
  const prev = process.env.PROXY_POOL;
  process.env.PROXY_POOL = 'http://env:1\nhttp://env:2';
  setLivePoolForTests(['http://live:9']);
  assert.deepEqual(getProxyPool(), ['http://env:1', 'http://env:2']);
  if (prev === undefined) delete process.env.PROXY_POOL;
  else process.env.PROXY_POOL = prev;
  setLivePoolForTests([]);
});

test('user proxies take precedence over live list and env', () => {
  const prev = process.env.PROXY_POOL;
  process.env.PROXY_POOL = 'http://env:1';
  setLivePoolForTests(['http://live:9']);
  setUserProxies(['http://user:pass@9.9.9.9:8080']);
  assert.deepEqual(getProxyPool(), ['http://user:pass@9.9.9.9:8080']);
  clearUserProxies();
  assert.deepEqual(getProxyPool(), ['http://env:1']);
  if (prev === undefined) delete process.env.PROXY_POOL;
  else process.env.PROXY_POOL = prev;
  setLivePoolForTests([]);
});

test('splitPool still parses live-list host:port:user:pass rows', () => {
  const pool = splitPool('10.0.0.1:8081:u:p==\n');
  assert.equal(pool.length, 1);
  assert.match(pool[0], /^http:\/\/u:p%3D%3D@10\.0\.0\.1:8081$/);
});

test('port 1082 is stored as socks5', () => {
  const pool = splitPool('residential.example.com:1082:user+country=de:secret');
  assert.equal(pool.length, 1);
  assert.match(pool[0], /^socks5:\/\//);
  assert.match(pool[0], /residential\.example\.com:1082/);
});

test('a plain text feed is not read as JSON', () => {
  assert.equal(parseJsonFeed('10.0.0.1:8080\n10.0.0.2:8080\n'), null);
  assert.equal(parseJsonFeed(''), null);
});

test('a JSON feed becomes pool lines', () => {
  const parsed = parseJsonFeed(JSON.stringify({
    count: 2,
    proxies: [
      { proxy_url: 'http://user:pass@10.0.0.1:8080', residential: true },
      { hostport: '10.0.0.2:3128', residential: false },
    ],
  }));
  assert.ok(parsed);
  assert.equal(parsed.list.length, 2);
  assert.equal(parsed.list[0], 'http://user:pass@10.0.0.1:8080');
  assert.equal(parsed.list[1], 'http://10.0.0.2:3128');
});

test('the verdict of a JSON feed overrides the guess made from the name', () => {
  const parsed = parseJsonFeed(JSON.stringify({
    proxies: [
      { proxy_url: 'http://10.0.0.1:8080', residential: true },
      { proxy_url: 'http://10.0.0.2:8080', residential: false },
    ],
  }));
  setProxyKinds(parsed.kinds);
  assert.equal(classifyProxy('http://10.0.0.1:8080'), 'residential');
  assert.equal(classifyProxy('http://10.0.0.2:8080'), 'datacenter');
  clearProxyKinds();
  assert.equal(classifyProxy('http://10.0.0.1:8080'), 'datacenter');
});

test('an entry without a verdict is left to the name', () => {
  const parsed = parseJsonFeed(JSON.stringify({
    proxies: [{ proxy_url: 'http://10.0.0.3:8080' }],
  }));
  setProxyKinds(parsed.kinds);
  assert.equal(classifyProxy('http://10.0.0.3:8080'), 'datacenter');
  clearProxyKinds();
});

test('the scheme of a feed entry travels with the pool', () => {
  const parsed = parseJsonFeed(JSON.stringify({
    proxies: [
      { proxy_url: 'socks5://10.0.0.4:1080', scheme: 'socks5' },
      { proxy_url: 'http://10.0.0.5:8080', scheme: 'http' },
    ],
  }));
  setProxySchemes(parsed.schemes);
  assert.equal(proxyScheme('socks5://10.0.0.4:1080'), 'socks5');
  assert.equal(isSocksProxy('socks5://10.0.0.4:1080'), true);
  assert.equal(isSocksProxy('http://10.0.0.5:8080'), false);
  clearProxySchemes();
  assert.equal(proxyScheme('socks5://10.0.0.4:1080'), null);
});

test('an exit the feed verified against Google is known to work', () => {
  const parsed = parseJsonFeed(JSON.stringify({
    proxies: [
      { proxy_url: 'http://10.0.0.6:8080', google_ok: true, usable: true },
      { proxy_url: 'http://10.0.0.7:8080', google_ok: false, usable: true },
    ],
  }));
  setVerifiedProxies(parsed.verified);
  assert.equal(isVerifiedProxy('http://10.0.0.6:8080'), true);
  assert.equal(isVerifiedProxy('http://10.0.0.7:8080'), false);
  clearVerifiedProxies();
  assert.equal(isVerifiedProxy('http://10.0.0.6:8080'), false);
});

test('a SOCKS5 exit the feed published is not dialled as an HTTP proxy', () => {
  const parsed = parseJsonFeed(JSON.stringify({
    proxies: [{ proxy_url: 'socks5://10.0.0.8:1080', scheme: 'socks5' }],
  }));
  setProxySchemes(parsed.schemes);
  const { preferHttp } = require('../api/lib/google');
  assert.equal(preferHttp('socks5://10.0.0.8:1080'), 'socks5://10.0.0.8:1080');
  clearProxySchemes();
  assert.equal(preferHttp('socks5://10.0.0.8:1080'), 'http://10.0.0.8:1080');
});

test('a SOCKS5 proxy is checked with a SOCKS handshake, not with CONNECT', async () => {
  const net = require('node:net');
  const { checkSocks5 } = require('../api/lib/proxyFetch');
  const server = net.createServer((sock) => {
    sock.once('data', (chunk) => {
      assert.equal(chunk[0], 0x05);
      assert.equal(chunk[1], 0x01);
      sock.write(Buffer.from([0x05, 0x00]));
      sock.once('data', (request) => {
        assert.equal(request[0], 0x05);
        assert.equal(request[1], 0x01);
        sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
      });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const ok = await checkSocks5(`socks5://127.0.0.1:${port}`, 2000, 'www.google.com:443');
    assert.equal(ok, 'ok');
  } finally {
    server.close();
  }
});

test('a SOCKS5 proxy that refuses the handshake is not alive', async () => {
  const net = require('node:net');
  const { checkSocks5 } = require('../api/lib/proxyFetch');
  const server = net.createServer((sock) => {
    sock.once('data', () => sock.write(Buffer.from([0x05, 0xff])));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const ok = await checkSocks5(`socks5://127.0.0.1:${port}`, 2000, 'www.google.com:443');
    assert.equal(ok, 'refused');
  } finally {
    server.close();
  }
});
