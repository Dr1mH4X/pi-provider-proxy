import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { createModelRoutes } from '../src/routing.js';
import { listen, socksProxy } from './fixtures/transport/servers.js';

const model = { api: 'openai-codex-responses' };
const target = 'http://model.invalid/v1';
function run(_model, work, options) {
  const done = work(options);
  return { result: () => done };
}
async function get(fetch) { return (await fetch(target)).text(); }

async function endpoint(t, name) {
  const sockets = new Map();
  const server = http.createServer((req, res) => {
    if (!sockets.has(req.socket)) sockets.set(req.socket, once(req.socket, 'close'));
    res.end(name);
  });
  const proxy = await socksProxy(t, await listen(t, server));
  return { route: `socks5h://127.0.0.1:${proxy.port}`, sockets };
}

test('route change lets a running SDK finish on its old transport, then closes its sockets', { timeout: 8000 }, async t => {
  const a = await endpoint(t, 'first');
  const b = await endpoint(t, 'second');
  let selected = a.route;
  const routes = createModelRoutes(() => selected);
  t.after(() => routes.dispose());
  const call = routes.wrap('provider', run);
  const started = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  const inFlight = call(model, async ({ fetch }) => {
    assert.equal(await get(fetch), 'first');
    started.resolve();
    await proceed.promise;
    return get(fetch); // a later HTTP exchange in the same logical stream
  });
  await started.promise;
  selected = b.route;
  routes.refresh();
  try {
    assert.equal(await call(model, ({ fetch }) => get(fetch)).result(), 'second');
  } finally { proceed.resolve(); }
  assert.equal(await inFlight.result(), 'first');
  await Promise.all(a.sockets.values());
  routes.dispose();
  await Promise.all(b.sockets.values());
  assert.throws(() => call(model, () => {}), /session is closed/);
});

test('invalidating a resolved env route closes the idle pool and a new stream fails closed', { timeout: 8000 }, async t => {
  const dst = await endpoint(t, 'routed');
  let invalid = false;
  const routes = createModelRoutes(() => {
    if (invalid) throw new Error('Proxy variable unavailable');
    return dst.route;
  });
  t.after(() => routes.dispose());
  const call = routes.wrap('provider', run);
  assert.equal(await call(model, ({ fetch }) => get(fetch)).result(), 'routed');
  invalid = true;
  routes.refresh();
  await Promise.all(dst.sockets.values());
  assert.throws(() => call(model, () => assert.fail('delegate called')), /Proxy variable unavailable/);
});

test('shutdown disposal closes a pending model stream transport', { timeout: 8000 }, async t => {
  const dst = await endpoint(t, 'routed');
  const routes = createModelRoutes(() => dst.route);
  const started = Promise.withResolvers();
  const hold = Promise.withResolvers();
  const call = routes.wrap('provider', run);
  const stream = call(model, async ({ fetch }) => {
    assert.equal(await get(fetch), 'routed');
    started.resolve();
    return hold.promise;
  });
  await started.promise;
  const closed = Promise.all(dst.sockets.values());
  routes.dispose();
  await closed;
  hold.resolve();
  await stream.result();
});
test('model route keeps Codex auto transport when the session follows the model route', { timeout: 8000 }, async t => {
  const dst = await endpoint(t, 'routed');
  const routes = createModelRoutes(() => dst.route, () => true);
  t.after(() => routes.dispose());
  const call = routes.wrap('provider', run);
  await call(model, options => {
    assert.equal(options.transport, 'auto');
    assert.equal(typeof options.fetch, 'function');
    return get(options.fetch);
  }, { transport: 'auto' }).result();
  await Promise.all(dst.sockets.values());
});

test('model route keeps SSE when the session does not follow the model route', { timeout: 8000 }, async t => {
  const dst = await endpoint(t, 'routed');
  const routes = createModelRoutes(() => dst.route, () => false);
  t.after(() => routes.dispose());
  const call = routes.wrap('provider', run);
  await call(model, options => {
    assert.equal(options.transport, 'sse');
    return get(options.fetch);
  }, { transport: 'auto' }).result();
  await Promise.all(dst.sockets.values());
});

test('unbind releases the proxy and forwards the caller’s original fetch and transport', { timeout: 8000 }, async t => {
  const dst = await endpoint(t, 'routed');
  let selected = dst.route;
  const routes = createModelRoutes(() => selected);
  t.after(() => routes.dispose());
  const call = routes.wrap('provider', run);
  const supplied = { fetch: () => {}, transport: 'auto' };
  await call(model, async opts => {
    assert.equal(opts.transport, 'sse');
    assert.equal(await get(opts.fetch), 'routed');
  }, supplied).result();
  // Even without a save event the resolved route is rechecked at request time.
  selected = undefined;
  assert.equal(await call(model, async opts => opts, supplied).result(), supplied);
  await Promise.all(dst.sockets.values());
});
