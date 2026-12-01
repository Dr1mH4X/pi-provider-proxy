import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { createRequire } from 'node:module';
import { networkInterfaces } from 'node:os';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { connectProxy, listen, socksProxy } from './fixtures/transport/servers.js';

// Capture Node's actual globals (and initialize bundled Undici) before loading
// either npm implementation, as a Pi extension loaded early might do.
const nativeFetch = globalThis.fetch;
const NativeWebSocket = globalThis.WebSocket;
const { createSessionNetwork } = await import('../src/session-network.js');
const npmUndici = await import('undici');
const slots = [1, 2].map(v => Symbol.for(`undici.globalDispatcher.${v}`));
const deadline = { timeout: 12_000 };
const route = port => `http://127.0.0.1:${port}`;
const text = async response => (await response).text();

function network(t) {
  const result = createSessionNetwork();
  t.after(() => result.dispose());
  return result;
}

async function endpoint(t) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'text/plain' });
    res.end(gzipSync('fixture'));
  });
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.write(Buffer.from([0x81, 2, 0x6f, 0x6b]));
    socket.once('data', () => socket.end(Buffer.from([0x88, 0])));
  });
  const port = await listen(t, server);
  return { port, url: `http://fixture.invalid:${port}`, local: route(port) };
}

async function socketMessage(WebSocket, url) {
  const socket = new WebSocket(url.replace('http:', 'ws:'));
  const message = await new Promise((resolve, reject) => {
    socket.addEventListener('message', e => resolve(e.data), { once: true });
    socket.addEventListener('error', e => reject(e.error ?? new Error('WebSocket failed')), { once: true });
  });
  const closed = once(socket, 'close');
  socket.close();
  await closed;
  return message;
}

test('native and npm defaults use the current session route, including captured fetch and WebSocket', deadline, async t => {
  const dst = await endpoint(t);
  const proxy = await connectProxy(t, dst.port);
  const session = network(t);
  const original = slots.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  session.set(route(proxy.port));
  assert.equal(fetch, nativeFetch);
  assert.equal(WebSocket, NativeWebSocket);
  for (const call of [nativeFetch, npmUndici.fetch]) {
    assert.equal(await text(call(dst.url)), 'fixture');
    assert.equal(await text(call(dst.local)), 'fixture');
  }
  for (const Socket of [NativeWebSocket, npmUndici.WebSocket]) {
    assert.equal(await socketMessage(Socket, dst.url), 'ok');
  }
  assert.ok(proxy.requests.length > 0);
  assert.deepEqual([...new Set(proxy.requests.map(r => r.authority))], [`fixture.invalid:${dst.port}`]);
  const hooks = slots.map(key => globalThis[key]);
  session.set(route(proxy.port));
  const socks = await socksProxy(t, dst.port);
  session.set(`socks5h://127.0.0.1:${socks.port}`);
  for (const [i, key] of slots.entries()) assert.equal(globalThis[key], hooks[i]);
  assert.equal(await text(nativeFetch(dst.url)), 'fixture');
  assert.equal(socks.requests[0].host, 'fixture.invalid');
  session.set(undefined);
  assert.deepEqual(slots.map(key => Object.getOwnPropertyDescriptor(globalThis, key)), original);
  await session.dispose();
});

test('session fetch and WebSocket reconnect through the selected route', deadline, async t => {
  const dst = await endpoint(t);
  const session = network(t);
  const fetchProxy = await socksProxy(t, dst.port, { resetConnections: 3 });
  session.set(`socks5h://127.0.0.1:${fetchProxy.port}`);
  assert.equal(await text(nativeFetch(dst.url)), 'fixture');
  assert.equal(fetchProxy.connections, 4);
  assert.equal(fetchProxy.requests.length, 1);

  const wsProxy = await socksProxy(t, dst.port, { resetConnections: 1 });
  session.set(`socks5h://127.0.0.1:${wsProxy.port}`);
  assert.equal(await socketMessage(NativeWebSocket, dst.url), 'ok');
  assert.equal(wsProxy.connections, 2);
  assert.equal(wsProxy.requests.length, 1);
});

test('session Fetch stops opening connections after the last waiter cancels', deadline, async t => {
  let attempts = 0;
  const proxy = net.createServer(socket => {
    attempts++;
    socket.destroy();
  });
  const port = await listen(t, proxy);
  network(t).set(`socks5h://127.0.0.1:${port}`);
  for (const fetch of [nativeFetch, npmUndici.fetch]) {
    const controller = new AbortController();
    const first = once(proxy, 'connection');
    const expected = attempts + 1;
    const rejected = assert.rejects(fetch('http://fixture.invalid/abort', { signal: controller.signal }), { name: 'AbortError' });
    await first;
    controller.abort();
    await rejected;
    await delay(750);
    assert.equal(attempts, expected);
  }
});

test('cancelling one session Fetch preserves a concurrent waiter for the same origin', deadline, async t => {
  const dst = await endpoint(t);
  const proxy = await socksProxy(t, dst.port, { resetConnections: 2 });
  network(t).set(`socks5h://127.0.0.1:${proxy.port}`);
  const controller = new AbortController();
  const failed = assert.rejects(nativeFetch(dst.url, { signal: controller.signal }), { name: 'AbortError' });
  const live = text(nativeFetch(dst.url));
  // Both initial connections are reset. One caller cancels during backoff.
  for (let i = 0; i < 100 && proxy.connections < 2; i++) await delay(5);
  assert.ok(proxy.connections >= 2);
  controller.abort();
  await failed;
  assert.equal(await live, 'fixture');
  assert.ok(proxy.connections > 2);
});

test('proxy failure and unresolved routes block remote dispatch and preserve loopback', deadline, async t => {
  const dst = await endpoint(t);
  const proxy = await connectProxy(t, dst.port, { deny: true });
  const session = network(t);
  session.set(route(proxy.port));
  await assert.rejects(nativeFetch(dst.url), error => /407/.test((error.cause?.cause ?? error.cause)?.message));
  assert.equal(proxy.requests.length, 1);
  const blocked = new Error('Missing proxy environment variable.');
  session.set(blocked);
  for (const call of [nativeFetch, npmUndici.fetch]) {
    await assert.rejects(call(dst.url), error => error.cause === blocked);
    assert.equal(await text(call(dst.local)), 'fixture');
  }
  await assert.rejects(npmUndici.request(dst.url), error => error === blocked);
  await assert.rejects(socketMessage(NativeWebSocket, dst.url));
  const independentProxy = await connectProxy(t, dst.port);
  const explicit = new npmUndici.ProxyAgent(route(independentProxy.port));
  t.after(() => explicit.close());
  assert.equal(await text(npmUndici.fetch(dst.url, { dispatcher: explicit })), 'fixture');
  assert.equal(independentProxy.requests.length, 1);
  session.set('http://secret:fixture@invalid:bad');
  await assert.rejects(nativeFetch(dst.url), error => /Invalid proxy URL/.test(error.cause?.message) && !/secret/.test(error.cause.message));
  assert.equal(proxy.requests.length, 1);
});

test('retiring a route lets an active stream finish across change and disposal', deadline, async t => {
  let finish;
  const port = await listen(t, http.createServer((req, res) => {
    res.write('first');
    finish = () => res.end('last');
  }));
  const proxy = await connectProxy(t, port);
  const session = network(t);
  session.set(route(proxy.port));
  const reader = (await nativeFetch(`http://stream.invalid:${port}`)).body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'first');
  session.set(new Error('unavailable'));
  const disposed = session.dispose();
  finish();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'last');
  assert.equal((await reader.read()).done, true);
  await disposed;
});

test('direct connects to a local non-loopback interface, bypassing the previous default dispatcher', deadline, async t => {
  const address = Object.values(networkInterfaces()).flat().find(entry => entry.family === 'IPv4' && !entry.internal)?.address;
  if (!address) return t.skip('Requires a local non-loopback IPv4 address');
  const server = http.createServer((req, res) => res.end('direct'));
  server.listen(0, address);
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const original = globalThis[slots[0]];
  globalThis[slots[0]] = { dispatch() { throw new Error('previous default'); } };
  t.after(() => { globalThis[slots[0]] = original; });
  const session = network(t);
  const url = `http://${address}:${server.address().port}`;
  session.set('direct');
  assert.equal(await text(npmUndici.fetch(url)), 'direct');
  session.set(undefined);
  await assert.rejects(npmUndici.fetch(url), error => error.cause?.message === 'previous default');
});

test('a missing modern slot delegates loopback to the legacy ABI and restores its exact descriptor', deadline, async t => {
  const dst = await endpoint(t);
  const [v1, v2] = slots;
  const saved = Object.getOwnPropertyDescriptor(globalThis, v2);
  if (saved) globalThis[v2] = undefined;
  const before = Object.getOwnPropertyDescriptor(globalThis, v2);
  const original = globalThis[v1];
  const legacyAgent = new npmUndici.Agent();
  globalThis[v1] = {
    dispatch(options, handler) {
      assert.equal(typeof handler.onHeaders, 'function');
      return legacyAgent.dispatch(options, handler);
    },
  };
  const session = createSessionNetwork();
  t.after(async () => {
    await session.dispose();
    globalThis[v1] = original;
    if (saved) Object.defineProperty(globalThis, v2, saved);
    await legacyAgent.close();
  });
  session.set(new Error('blocked'));
  const captured = globalThis[v2];
  assert.equal(await text(nativeFetch(dst.local)), 'fixture');
  session.set(undefined);
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, v2), before);
  // An extension may have saved the facade itself as an explicit dispatcher.
  assert.equal(await text(npmUndici.fetch(dst.local, { dispatcher: captured })), 'fixture');
});

test('route changes and shutdown respect a later independent slot replacement', () => {
  const original = globalThis[slots[0]];
  const session = createSessionNetwork();
  try {
    session.set('direct');
    const later = {};
    globalThis[slots[0]] = later;
    session.set(new Error('blocked'));
    assert.equal(globalThis[slots[0]], later);
    session.dispose();
    assert.equal(globalThis[slots[0]], later);
  } finally {
    session.dispose();
    globalThis[slots[0]] = original;
  }
});

test('Pi runtime resets use the live model on the first fetch or WebSocket and preserve host defaults', deadline, async t => {
  const piEntry = import.meta.resolve('@earendil-works/pi-coding-agent');
  const { configureHttpDispatcher } = await import(new URL('./core/http-dispatcher.js', piEntry));
  const piUndici = createRequire(piEntry)('undici');
  const dst = await endpoint(t);
  const hostProxy = await connectProxy(t, dst.port);
  const modelProxy = await connectProxy(t, dst.port);
  const agents = [];
  t.after(() => Promise.all(agents.map(agent => agent.close())));
  // Force even loopback through a fixture. EnvHttpProxyAgent rereads no_proxy
  // at dispatch, so keep the fixture environment for the whole test.
  const env = process.env;
  process.env = { ...env, http_proxy: route(hostProxy.port), https_proxy: route(hostProxy.port), no_proxy: '', NO_PROXY: '' };
  t.after(() => { process.env = env; });
  function configure(timeout) {
    configureHttpDispatcher(timeout);
    agents.push(globalThis[slots[1]]);
    return slots.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  }

  configure(300_000);
  const proto = Object.getPrototypeOf(agents[0]);
  const originalMethod = Object.getOwnPropertyDescriptor(proto, 'dispatch');
  const capturedFetch = globalThis.fetch;
  const session = network(t);
  session.set(route(modelProxy.port));
  configure(60_000); // TUI applyRuntimeSettings, after the last extension event.
  assert.equal(await text(capturedFetch(dst.url)), 'fixture');
  assert.ok(modelProxy.requests.length);
  assert.equal(hostProxy.requests.length, 0);
  assert.equal(await text(nativeFetch(dst.url)), 'fixture');
  const latest = configure(30_000); // /settings can do it again, without /reload.
  assert.equal(await socketMessage(globalThis.WebSocket, dst.url), 'ok');
  assert.equal(await socketMessage(NativeWebSocket, dst.url), 'ok');
  assert.equal(hostProxy.requests.length, 0);

  const blocked = new Error('blocked');
  session.set(blocked);
  await assert.rejects(capturedFetch(dst.url), err => err.cause === blocked);
  const explicit = new piUndici.EnvHttpProxyAgent({ httpProxy: route(hostProxy.port), noProxy: '', proxyTunnel: true });
  agents.push(explicit);
  assert.equal(await text(capturedFetch(dst.url, { dispatcher: explicit })), 'fixture');
  // Even a former Pi default is independent once Pi has replaced it.
  assert.equal(await text(capturedFetch(dst.url, { dispatcher: agents[0] })), 'fixture');
  assert.equal(await text(capturedFetch(dst.local)), 'fixture');
  assert.ok(hostProxy.requests.some(r => r.authority === `127.0.0.1:${dst.port}`));
  session.set(undefined);
  assert.equal(await text(capturedFetch(dst.url)), 'fixture');
  assert.equal(hostProxy.requests.at(-1).authority, `fixture.invalid:${dst.port}`);
  await session.dispose();
  assert.deepEqual(slots.map(key => Object.getOwnPropertyDescriptor(globalThis, key)), latest);
  assert.deepEqual(Object.getOwnPropertyDescriptor(proto, 'dispatch'), originalMethod);

  const nextSession = network(t);
  nextSession.set(blocked);
  await session.dispose(); // A late second release must leave the new session armed.
  await assert.rejects(capturedFetch(dst.url), err => err.cause === blocked);
  await nextSession.dispose();
  assert.deepEqual(Object.getOwnPropertyDescriptor(proto, 'dispatch'), originalMethod);
});

test('Pi 1.7 configured globals, its Undici, and previously captured native fetch all use the route', deadline, async t => {
  const piEntry = import.meta.resolve('@earendil-works/pi-coding-agent');
  const { configureHttpDispatcher } = await import(new URL('./core/http-dispatcher.js', piEntry));
  const piUndici = createRequire(piEntry)('undici');
  configureHttpDispatcher();
  const piOriginal = slots.map(key => globalThis[key]);
  const piFetch = globalThis.fetch;
  const piSocket = globalThis.WebSocket;
  assert.equal(piFetch, piUndici.fetch);
  assert.notEqual(piFetch, nativeFetch);
  assert.notEqual(piOriginal[0], piOriginal[1]);
  const dst = await endpoint(t);
  const proxy = await connectProxy(t, dst.port);
  const session = network(t);
  session.set(route(proxy.port));
  for (const call of [piFetch, nativeFetch, npmUndici.fetch]) {
    assert.equal(await text(call(dst.url)), 'fixture');
    assert.equal(await text(call(dst.local)), 'fixture');
  }
  for (const Socket of [piSocket, NativeWebSocket]) assert.equal(await socketMessage(Socket, dst.url), 'ok');
  assert.ok(proxy.requests.length > 0);
  assert.ok(proxy.requests.every(r => r.authority === `fixture.invalid:${dst.port}`));
  const request = await piUndici.request(dst.url);
  assert.equal(request.statusCode, 200);
  await request.body.dump();
  session.set(undefined);
  for (const [i, key] of slots.entries()) assert.equal(globalThis[key], piOriginal[i]);
  await piOriginal[1].close();
});
