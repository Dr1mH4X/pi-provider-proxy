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
import { createTransport, validateProxyUrl } from '../src/transport.js';
import { connectProxy, listen, socksProxy } from './fixtures/transport/servers.js';

const transportModule = new URL('../src/transport.js', import.meta.url).href;
const cert = new URL('./fixtures/transport/localhost-cert.pem', import.meta.url);
const key = new URL('./fixtures/transport/localhost-key.pem', import.meta.url);
const deadline = { timeout: 15_000 };

function transport(t, route) {
  const result = createTransport(route);
  t.after(() => result.close());
  return result;
}

async function origin(t, tls) {
  const requests = [];
  const handle = async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    res.end('origin');
  };
  const server = tls ? https.createServer(tls, handle) : http.createServer(handle);
  return { port: await listen(t, server), requests };
}

// Process-scoped proxy/CA settings exercise Node's startup behavior without mutating the test runner.
async function childFetch(route, url, env, modelPost = false) {
  const script = `import { createTransport } from ${JSON.stringify(transportModule)};
    const t = createTransport(process.argv[1], { modelPool: ${modelPost} });
    try { console.log(await (await t.fetch(process.argv[2], ${modelPost ? "{ method: 'POST', body: 'fixture' }" : 'undefined'})).text()); }
    finally { await t.close(); }`;
  const { stdout } = await promisify(execFile)(process.execPath,
    ['--input-type=module', '-e', script, route, url], { env: { ...process.env, ...env }, timeout: 5000 });
  return stdout.trim();
}

test('validate endpoint authorities and redact malformed input', () => {
  assert.equal(validateProxyUrl('HTTPS://LOCALHOST:443/'), 'https://localhost/');
  assert.equal(validateProxyUrl(new URL('socks5://[::1]')), 'socks5://[::1]');
  for (const bad of [undefined, 'direct', 'ftp://localhost', 'http:/localhost', 'http://',
    'http://localhost?', 'http://localhost#', 'http://localhost/a/..', 'http://localhost\\evil',
    'http://localhost:0', 'http://localhost:99999', 'http://fake:p%XX@host', 'http://host\n',
    `socks5://user:${'a'.repeat(256)}@localhost`, 'https://synthetic-secret@host:bad']) {
    assert.throws(() => validateProxyUrl(bad), err => {
      assert.ok(err instanceof TypeError);
      assert.match(err.message, /Invalid proxy URL/);
      assert.doesNotMatch(inspect(err), /synthetic-secret|p%XX/);
      return true;
    });
  }
});

test('HTTP CONNECT isolates proxy credentials from the native Request and origin', deadline, async t => {
  const dst = await origin(t);
  const proxy = await connectProxy(t, dst.port);
  const via = transport(t, `http://fixture:p%40ss@127.0.0.1:${proxy.port}`);
  const request = new Request(`http://provider.invalid:${dst.port}/v1`, {
    method: 'POST', headers: { authorization: 'Bearer origin-fixture' }, body: 'payload',
  });
  assert.equal(await (await via.fetch(request)).text(), 'origin');
  assert.equal(proxy.requests[0].authority, `provider.invalid:${dst.port}`);
  assert.equal(proxy.requests[0].headers['proxy-authorization'], `Basic ${Buffer.from('fixture:p@ss').toString('base64')}`);
  assert.equal(proxy.requests[0].headers.authorization, undefined);
  assert.equal(dst.requests[0].headers['proxy-authorization'], undefined);
  assert.equal(dst.requests[0].headers.authorization, 'Bearer origin-fixture');
  assert.equal(dst.requests[0].body, 'payload');
  assert.equal(dst.requests[0].url, '/v1');
});

for (const scheme of ['socks5', 'socks5h']) {
  test(`${scheme} sends the correct destination address type and proxy credentials`, deadline, async t => {
    const dst = await origin(t);
    const proxy = await socksProxy(t, dst.port, { auth: true });
    const via = transport(t, `${scheme}://f%40ke:p%3Ass@127.0.0.1:${proxy.port}`);
    const host = scheme === 'socks5' ? 'localhost' : 'remote-dns-only.invalid';
    assert.equal(await (await via.fetch(`http://${host}:${dst.port}/test`)).text(), 'origin');
    const req = proxy.requests[0];
    assert.equal(req.port, dst.port);
    if (scheme === 'socks5h') {
      assert.equal(req.type, 3);
      assert.equal(req.host, host);
    } else {
      assert.ok(req.type === 1 || req.type === 4);
      assert.ok(['127.0.0.1', '00000000000000000000000000000001'].includes(req.host));
    }
    assert.equal(req.username, 'f@ke');
    assert.equal(req.password, 'p:ss');
    assert.equal(dst.requests[0].headers['proxy-authorization'], undefined);
    assert.equal(dst.requests[0].headers.host, `${host}:${dst.port}`);
  });
}

test('OAuth retries only a transient SOCKS handshake, before posting credentials', deadline, async t => {
  const dst = await origin(t);
  for (const deny of [false, true]) {
    const proxy = await socksProxy(t, dst.port, { resetConnections: deny ? 0 : 1, deny });
    const via = createTransport(`socks5h://127.0.0.1:${proxy.port}`, { retrySocksHandshake: true });
    t.after(() => via.close());
    const call = via.fetch('http://provider.invalid/oauth/token', { method: 'POST', body: 'fixture' });
    if (deny) await assert.rejects(call);
    else assert.equal(await (await call).text(), 'origin');
    assert.equal(proxy.connections, deny ? 1 : 2);
    assert.equal(dst.requests.length, 1);
  }
});

for (const scheme of ['http', 'socks5h']) {
  test(`a reset during TLS setup through ${scheme} opens another tunnel and submits the model POST once`, deadline, async t => {
    const requests = [];
    const secure = https.createServer({ cert: await readFile(cert), key: await readFile(key) }, (req, res) => {
      requests.push(req.method); req.resume(); res.end('origin');
    });
    let clientHello;
    const gate = net.createServer(socket => {
      if (clientHello !== undefined) return secure.emit('connection', socket);
      socket.once('data', data => { clientHello = data[0]; socket.destroy(); });
    });
    const port = await listen(t, gate);
    const proxy = scheme === 'http' ? await connectProxy(t, port) : await socksProxy(t, port);
    const url = 'https://localhost/v1';
    assert.equal(await childFetch(`${scheme}://127.0.0.1:${proxy.port}`, url, { NODE_EXTRA_CA_CERTS: fileURLToPath(cert) }, true), 'origin');
    assert.equal(clientHello, 22);
    assert.equal(proxy.requests.length, 2);
    assert.deepEqual(requests, ['POST']);
  });
}

test('exhausting three silent retries reports the SOCKS reset and sends no POST', deadline, async t => {
  const dst = await origin(t);
  const proxy = await socksProxy(t, dst.port, { resetConnections: 5 });
  const via = transport(t, `socks5h://127.0.0.1:${proxy.port}`);
  await assert.rejects(via.fetch('https://provider.invalid/v1', { method: 'POST', body: 'fixture' }), error => {
    assert.equal(error.message, 'fetch failed');
    assert.equal(error.cause?.message, 'SOCKS proxy connection failed.');
    assert.equal(error.cause?.code, 'SOCKS_RESET');
    return true;
  });
  assert.equal(proxy.connections, 4);
  assert.equal(dst.requests.length, 0);
  // A later dispatch (including a host retry) starts its own connection budget.
  assert.equal(await (await via.fetch('http://provider.invalid/v1', { method: 'POST', body: 'new request' })).text(), 'origin');
  assert.equal(proxy.connections, 6);
  assert.deepEqual(dst.requests.map(request => request.body), ['new request']);
});

test('an exhausted HTTP CONNECT returns Undici’s original error without internal reconnects', deadline, async t => {
  const dst = await origin(t);
  const proxy = await connectProxy(t, dst.port, { resetConnections: 5 });
  const via = transport(t, `http://127.0.0.1:${proxy.port}`);
  await assert.rejects(via.fetch('http://provider.invalid/v1', { signal: AbortSignal.timeout(3500) }), error => {
    assert.equal(error.message, 'fetch failed');
    assert.equal(error.cause?.code, 'UND_ERR_SOCKET');
    return true;
  });
  assert.equal(proxy.requests.length, 4);
  assert.equal(dst.requests.length, 0);
});

test('a model POST already received by the origin is not replayed on reset', deadline, async t => {
  let posts = 0;
  const port = await listen(t, http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume the entire body */ }
    posts++; res.socket.destroy();
  }));
  const proxy = await socksProxy(t, port);
  const via = createTransport(`socks5h://127.0.0.1:${proxy.port}`, { modelPool: true });
  t.after(() => via.close());
  await assert.rejects(via.fetch('http://model.invalid/v1', { method: 'POST', body: 'fixture' }));
  assert.equal(posts, 1);
  assert.equal(proxy.connections, 1);
});

test('a proxy failure cannot fall back, and transports close independently', deadline, async t => {
  const dst = await origin(t);
  const url = `http://127.0.0.1:${dst.port}`;
  const direct = transport(t, 'direct');
  const http = await connectProxy(t, dst.port, { deny: true });
  const socks = await socksProxy(t, dst.port, { deny: true, auth: true });
  for (const [scheme, proxy] of [['http', http], ['socks5', socks]]) {
    const via = transport(t, `${scheme}://fixture:synthetic-secret@127.0.0.1:${proxy.port}`);
    await assert.rejects(via.fetch(url), err => {
      assert.doesNotMatch(inspect(err, { depth: 10 }), /synthetic-secret/);
      return true;
    });
    assert.equal(proxy.requests.length, 1);
    assert.equal(dst.requests.length, 0);
    await via.close();
    await assert.rejects(via.fetch(url), /closed/);
  }
  assert.equal(await (await direct.fetch(url)).text(), 'origin');
  assert.equal(dst.requests.length, 1);
  await assert.rejects(direct.fetch(url, { headers: { 'Proxy-Authorization': 'fake' } }), /proxy credentials/);
  assert.equal(dst.requests.length, 1);
});

test('direct bypasses environment proxy settings and proxy routes ignore NO_PROXY', deadline, async t => {
  const dst = await origin(t);
  const proxy = await connectProxy(t, dst.port);
  const envProxy = await connectProxy(t, dst.port, { deny: true });
  const envUrl = `http://127.0.0.1:${envProxy.port}`;
  const env = { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: envUrl, http_proxy: envUrl,
    HTTPS_PROXY: envUrl, https_proxy: envUrl, ALL_PROXY: envUrl, all_proxy: envUrl, NO_PROXY: '', no_proxy: '' };
  const url = `http://127.0.0.1:${dst.port}`;
  assert.equal(await childFetch('direct', url, env), 'origin');
  assert.equal(await childFetch(`http://127.0.0.1:${proxy.port}`, url, { ...env, NO_PROXY: '*', no_proxy: '*' }), 'origin');
  assert.equal(envProxy.requests.length, 0);
  assert.equal(proxy.requests.length, 1);
});

test('verify the TLS identity of the HTTPS proxy and the tunneled origin', deadline, async t => {
  const tls = { cert: await readFile(cert), key: await readFile(key) };
  const dst = await origin(t, tls);
  const proxy = await connectProxy(t, dst.port, { tls });
  const socks = await socksProxy(t, dst.port);
  const env = { NODE_EXTRA_CA_CERTS: fileURLToPath(cert) };
  const route = `https://localhost:${proxy.port}`;
  const target = `https://localhost:${dst.port}`;
  assert.equal(await childFetch(route, target, env), 'origin');
  await assert.rejects(childFetch(`https://127.0.0.1:${proxy.port}`, target, env), /CERT_ALTNAME_INVALID/);
  assert.equal(proxy.requests.length, 1);
  await assert.rejects(childFetch(route, `https://wrong-name.invalid:${dst.port}`, env), /CERT_ALTNAME_INVALID/);
  for (const scheme of ['socks5', 'socks5h']) {
    const via = `${scheme}://127.0.0.1:${socks.port}`;
    assert.equal(await childFetch(via, target, env), 'origin');
    await assert.rejects(childFetch(via, `https://127.0.0.1:${dst.port}`, env), /CERT_ALTNAME_INVALID/);
  }
  assert.equal(dst.requests.length, 3);
});

test('cancelling a model Fetch aborts a pending SOCKS handshake', deadline, async t => {
  const proxy = net.createServer(() => { /* Hold the SOCKS greeting open. */ });
  const port = await listen(t, proxy);
  const via = transport(t, `socks5h://127.0.0.1:${port}`);
  const controller = new AbortController();
  const request = via.fetch('https://pending.invalid/', { signal: controller.signal });
  setTimeout(() => controller.abort(), 30).unref();
  await assert.rejects(request, error => error.name === 'AbortError' || error.cause?.name === 'AbortError');
});

test('cancelling a direct model Fetch closes a pending TLS handshake', deadline, async t => {
  const server = net.createServer(() => { /* Accept TCP but never complete TLS. */ });
  const port = await listen(t, server);
  const via = transport(t, 'direct');
  const controller = new AbortController();
  const request = via.fetch(`https://127.0.0.1:${port}/`, { signal: controller.signal });
  setTimeout(() => controller.abort(), 30).unref();
  await assert.rejects(request, error => error.name === 'AbortError' || error.cause?.name === 'AbortError');
});

test('abort a streamed response through a SOCKS tunnel', deadline, async t => {
  let disconnect;
  const server = http.createServer((req, res) => {
    disconnect = once(res, 'close');
    res.write('first');
  });
  const port = await listen(t, server);
  const proxy = await socksProxy(t, port);
  const via = transport(t, `socks5h://127.0.0.1:${proxy.port}`);
  const ctrl = new AbortController();
  const response = await via.fetch(`http://test.invalid:${port}`, { signal: ctrl.signal });
  const reader = response.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'first');
  ctrl.abort();
  await assert.rejects(reader.read(), { name: 'AbortError' });
  await disconnect;
});
