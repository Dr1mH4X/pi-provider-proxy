import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspect, promisify } from 'node:util';
import { createSessionHttp } from '../src/session-http.js';
import { connectProxy, listen, socksProxy } from './fixtures/transport/servers.js';

const deadline = { timeout: 15_000 };
const certPath = new URL('./fixtures/transport/localhost-cert.pem', import.meta.url);
const tls = {
  cert: await readFile(certPath),
  key: await readFile(new URL('./fixtures/transport/localhost-key.pem', import.meta.url)),
};
const sessionModule = new URL('../src/session-http.js', import.meta.url).href;

function session(t) {
  const via = createSessionHttp();
  t.after(() => via.dispose());
  return via;
}

function lookupLocal(host, options, callback) {
  callback(null, ...(options.all ? [[{ address: '127.0.0.1', family: 4 }]] : ['127.0.0.1', 4]));
}

async function origin(t, secure = false) {
  const requests = [];
  const handle = async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ path: req.url, headers: req.headers, sni: req.socket.servername,
      body: Buffer.concat(chunks).toString() });
    res.end('origin');
  };
  const port = await listen(t, secure ? https.createServer(tls, handle) : http.createServer(handle));
  return { port, requests };
}

async function request(url, options = {}, body) {
  const core = url.startsWith('https:') ? https : http;
  const req = body ? core.request(url, { ...options, method: 'POST' }) : core.get(url, options);
  assert.equal(req.protocol, new URL(url).protocol);
  const response = once(req, 'response');
  if (body) req.end(body);
  const [res] = await response;
  const chunks = [];
  for await (const chunk of res) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

test('native request preserves origin headers and body, isolating CONNECT credentials', deadline, async t => {
  const dst = await origin(t);
  const proxy = await connectProxy(t, dst.port);
  const via = session(t);
  via.set(`http://fixture:p%40ss@127.0.0.1:${proxy.port}`);
  const url = `http://remote.invalid:${dst.port}/native?q=1`;
  assert.equal(await request(url, { headers: { authorization: 'Bearer origin' } }, 'payload'), 'origin');
  assert.equal(proxy.requests[0].authority, `remote.invalid:${dst.port}`);
  assert.equal(proxy.requests[0].headers['proxy-authorization'], `Basic ${Buffer.from('fixture:p@ss').toString('base64')}`);
  assert.equal(proxy.requests[0].headers.authorization, undefined);
  assert.equal(dst.requests[0].headers.host, `remote.invalid:${dst.port}`);
  assert.equal(dst.requests[0].headers.authorization, 'Bearer origin');
  assert.equal(dst.requests[0].headers['proxy-authorization'], undefined);
  assert.equal(dst.requests[0].path, '/native?q=1');
  assert.equal(dst.requests[0].body, 'payload');
  for (const headers of [{ 'Proxy-Authorization': 'secret' }, ['Proxy-Authorization', 'secret'],
    [['Proxy-Authorization', 'secret']]]) {
    await assert.rejects(request(url, { headers }), /proxy credentials/);
  }
  assert.equal(proxy.requests.length, 1);
});

for (const scheme of ['http', 'socks5', 'socks5h']) {
  test(`native HTTPS via ${scheme} preserves SNI, per-request CA and certificate checks`, deadline, async t => {
    const dst = await origin(t, true);
    const proxy = scheme === 'http' ? await connectProxy(t, dst.port) : await socksProxy(t, dst.port, { auth: true });
    const via = session(t);
    via.set(`${scheme}://fixture:p%40ss@127.0.0.1:${proxy.port}`);
    const url = `https://remote.invalid:${dst.port}/tls`;
    const options = { lookup: lookupLocal, servername: 'localhost' };
    assert.equal(await request(url, { ...options, ca: tls.cert }), 'origin');
    assert.equal(dst.requests[0].sni, 'localhost');
    assert.equal(dst.requests[0].headers.host, `remote.invalid:${dst.port}`);
    assert.equal(dst.requests[0].headers['proxy-authorization'], undefined);
    await assert.rejects(request(url, { ...options, ca: [] }), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    await assert.rejects(request(url, { lookup: lookupLocal, ca: tls.cert }), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
    assert.equal(dst.requests.length, 1);
    if (scheme.startsWith('socks')) {
      const { username, password, host, type, port } = proxy.requests[0];
      assert.equal(username, 'fixture');
      assert.equal(password, 'p@ss');
      assert.equal(port, dst.port);
      assert.equal(type, scheme === 'socks5' ? 1 : 3);
      assert.equal(host, scheme === 'socks5' ? '127.0.0.1' : 'remote.invalid');
    }
  });
}

for (const scheme of ['http', 'socks5h']) {
  test(`native HTTPS retries TLS setup through ${scheme}, then sends the POST once`, deadline, async t => {
    let starts = 0;
    let posts = 0;
    const secure = https.createServer(tls, async (req, res) => {
      for await (const _chunk of req) { /* consume the body */ }
      posts++;
      res.end('origin');
    });
    const gate = net.createServer(socket => {
      if (++starts > 1) return secure.emit('connection', socket);
      socket.once('data', () => socket.destroy());
    });
    const port = await listen(t, gate);
    const proxy = scheme === 'http' ? await connectProxy(t, port) : await socksProxy(t, port);
    session(t).set(`${scheme}://127.0.0.1:${proxy.port}`);
    assert.equal(await request(`https://remote.invalid:${port}`, { ca: tls.cert, servername: 'localhost' }, 'payload'), 'origin');
    assert.equal(starts, 2);
    assert.equal(proxy.requests.length, 2);
    assert.equal(posts, 1);
  });
}

test('cancelling native HTTP during proxy setup stops new connection attempts', deadline, async t => {
  let connections = 0;
  const controller = new AbortController();
  const proxy = net.createServer(socket => {
    connections++;
    socket.destroy();
    controller.abort();
  });
  session(t).set(`socks5h://127.0.0.1:${await listen(t, proxy)}`);
  await assert.rejects(request('http://remote.invalid/v1', { signal: controller.signal }));
  assert.equal(connections, 1);
});

for (const phase of ['SOCKS negotiation', 'origin TLS']) {
  test(`cancelling native HTTPS closes a socket stalled in ${phase}`, deadline, async t => {
    const stall = net.createServer();
    const port = await listen(t, stall);
    const proxy = phase === 'origin TLS' && await connectProxy(t, port);
    session(t).set(proxy ? `http://127.0.0.1:${proxy.port}` : `socks5h://127.0.0.1:${port}`);
    const controller = new AbortController();
    const incoming = once(stall, 'connection');
    const result = request(`https://remote.invalid:${port}`, { signal: controller.signal });
    const rejected = assert.rejects(result, { code: 'ABORT_ERR' });
    const [peer] = await incoming;
    const closed = once(peer, 'close');
    await once(peer, 'data');
    controller.abort();
    await rejected;
    await closed;
  });
}

test('cancelling a native SOCKS5 request also releases a pending destination lookup', deadline, async t => {
  const proxy = net.createServer(() => assert.fail('The proxy should not receive a connection before DNS completes.'));
  const port = await listen(t, proxy);
  session(t).set(`socks5://127.0.0.1:${port}`);
  const controller = new AbortController();
  const { promise: started, resolve: start } = Promise.withResolvers();
  const lookup = () => start();
  const rejected = assert.rejects(request('http://remote.invalid/', { lookup, signal: controller.signal }), { code: 'ABORT_ERR' });
  await started;
  controller.abort();
  await rejected;
});

test('unavailable routes fail closed while loopback and explicit agents use native routing', deadline, async t => {
  const dst = await origin(t);
  const secure = await origin(t, true);
  const via = session(t);
  const url = `http://remote.invalid:${dst.port}`;
  const custom = new http.Agent();
  t.after(() => custom.destroy());
  const original = http.globalAgent;
  const originalTls = https.globalAgent;
  const localSpy = t.mock.method(original, 'addRequest');
  const secureSpy = t.mock.method(originalTls, 'addRequest');
  const secret = 'synthetic-secret';
  for (const invalid of [new Error(secret), `ftp://${secret}@localhost`]) {
    via.set(invalid);
    await assert.rejects(request(url, { lookup: lookupLocal }), error => {
      assert.match(error.message, /unavailable/);
      assert.doesNotMatch(inspect(error), /synthetic-secret/);
      return true;
    });
  }
  assert.equal(dst.requests.length, 0);
  assert.equal(await request(`http://127.0.0.1:${dst.port}`), 'origin');
  assert.equal(await request(`https://localhost:${secure.port}`, { lookup: lookupLocal, ca: tls.cert }), 'origin');
  assert.equal(localSpy.mock.callCount(), 1);
  assert.equal(secureSpy.mock.callCount(), 1);
  for (const agent of [custom, false]) assert.equal(await request(url, { agent, lookup: lookupLocal }), 'origin');
  via.set('direct');
  assert.equal(await request(url, { lookup: lookupLocal }), 'origin');
  assert.equal(localSpy.mock.callCount(), 1);
  via.set(undefined);
  assert.equal(http.globalAgent, original);
  assert.equal(https.globalAgent, originalTls);
  assert.equal(await request(url, { lookup: lookupLocal }), 'origin');
  assert.equal(localSpy.mock.callCount(), 2);
});

test('a blocked route still reaches IPv6 loopback through the original HTTP agent', deadline, async t => {
  const server = http.createServer((req, res) => res.end('local'));
  server.listen(0, '::1');
  try {
    await once(server, 'listening');
  } catch (error) {
    if (['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(error.code)) return t.skip('IPv6 loopback unavailable');
    throw error;
  }
  t.after(() => new Promise(resolve => server.close(resolve)));
  const spy = t.mock.method(http.globalAgent, 'addRequest');
  session(t).set(new Error('disabled'));
  assert.equal(await request(`http://[::1]:${server.address().port}`), 'local');
  assert.equal(spy.mock.callCount(), 1);
});

test('denied CONNECT and SOCKS handshakes never fall back or expose proxy credentials', deadline, async t => {
  const dst = await origin(t);
  const via = session(t);
  const url = `http://remote.invalid:${dst.port}`;
  for (const [scheme, proxy] of [['http', await connectProxy(t, dst.port, { deny: true })],
    ['socks5h', await socksProxy(t, dst.port, { auth: true, deny: true })]]) {
    via.set(`${scheme}://fixture:synthetic-secret@127.0.0.1:${proxy.port}`);
    await assert.rejects(request(url, { lookup: lookupLocal }), error => {
      assert.match(error.message, /proxy connection failed/i);
      assert.doesNotMatch(inspect(error, { depth: null }), /synthetic-secret/);
      return true;
    });
    assert.equal(proxy.requests.length, 1);
  }
  assert.equal(dst.requests.length, 0);
});

test('route changes and disposal keep an existing response alive and respect replacement agents', deadline, async t => {
  let stream;
  const port = await listen(t, http.createServer((req, res) => { stream = res; res.write('first'); }));
  const proxy = await connectProxy(t, port);
  const original = http.globalAgent;
  const originalTls = https.globalAgent;
  const replacement = new http.Agent();
  t.after(() => { http.globalAgent = original; replacement.destroy(); });
  const via = session(t);
  via.set(`http://127.0.0.1:${proxy.port}`);
  const req = http.get(`http://remote.invalid:${port}`);
  const [res] = await once(req, 'response');
  const chunks = res[Symbol.asyncIterator]();
  assert.equal((await chunks.next()).value.toString(), 'first');
  http.globalAgent = replacement;
  via.set(new Error('disabled'));
  via.dispose();
  via.dispose();
  assert.equal(http.globalAgent, replacement);
  assert.equal(https.globalAgent, originalTls);
  stream.end('second');
  assert.equal((await chunks.next()).value.toString(), 'second');
  assert.equal((await chunks.next()).done, true);
  assert.equal(proxy.requests.length, 1);
});

test('HTTPS proxy verifies the proxy certificate and ignores ambient proxy routing', deadline, async t => {
  const dst = await origin(t);
  const proxy = await connectProxy(t, dst.port, { tls });
  const envProxy = await connectProxy(t, dst.port, { deny: true });
  const envUrl = `http://127.0.0.1:${envProxy.port}`;
  const script = `import http from 'node:http'; import { once } from 'node:events';
    import { createSessionHttp } from ${JSON.stringify(sessionModule)};
    const session = createSessionHttp(); session.set(process.argv[1]);
    try { const req = http.get(process.argv[2], {lookup: ${lookupLocal.toString()}});
      const [res] = await once(req, 'response'); for await (const chunk of res) process.stdout.write(chunk); }
    finally { session.dispose(); }`;
  const url = `http://remote.invalid:${dst.port}`;
  async function child(route) {
    return promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, route, url], {
      env: { ...process.env, NODE_EXTRA_CA_CERTS: fileURLToPath(certPath), NODE_USE_ENV_PROXY: '1',
        http_proxy: envUrl, HTTP_PROXY: envUrl, https_proxy: envUrl, HTTPS_PROXY: envUrl,
        NO_PROXY: '', no_proxy: '' }, timeout: 5000,
    });
  }
  assert.equal((await child(`https://localhost:${proxy.port}`)).stdout, 'origin');
  await assert.rejects(child(`https://127.0.0.1:${proxy.port}`), /proxy connection failed/i);
  assert.equal((await child('direct')).stdout, 'origin');
  assert.equal(envProxy.requests.length, 0);
  assert.equal(proxy.requests.length, 1);
  assert.equal(dst.requests.length, 2);
});
