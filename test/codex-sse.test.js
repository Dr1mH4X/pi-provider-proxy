import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { codexFetch } from '../src/codex-sse.js';
import { createTransport } from '../src/transport.js';
import { connectProxy, listen } from './fixtures/transport/servers.js';

const headers = { 'Content-Type': 'Text/Event-Stream; charset=utf-8' };
const completed = 'data: {"type":"response.completed"}\n\n';

function fixture({ type, pull, cancel } = {}) {
  let controller;
  const body = new ReadableStream({
    type, start(value) { controller = value; }, pull, cancel,
  }, { highWaterMark: 0 });
  const original = new Response(body, { headers });
  const fetch = (initSignal, logicalSignal) =>
    codexFetch(async () => original, logicalSignal)('http://model.invalid', { signal: initSignal });
  return { body, controller, fetch };
}

test('a chunked Codex completion and late tail reuse the same CONNECT tunnel and origin socket', { timeout: 5000 }, async t => {
  const sockets = [];
  let first;
  const server = createServer((req, res) => {
    sockets.push(req.socket);
    req.resume();
    res.writeHead(200, 'Streaming', sockets.length === 1 ? {} : headers);
    if (sockets.length === 1) {
      first = res;
      res.write(completed);
    } else res.end(completed);
  });
  const proxy = await connectProxy(t, await listen(t, server));
  const transport = createTransport(`http://127.0.0.1:${proxy.port}`, { modelPool: true });
  t.after(() => transport.close());
  const fetch = codexFetch(transport.fetch);
  const url = 'http://model.invalid/backend-api/codex/responses';
  const init = { method: 'POST', body: '{}' };
  const response = await fetch(url, init);
  assert.equal(response.url, url);
  assert.equal(response.type, 'basic');
  assert.equal(response.statusText, 'Streaming');
  assert.equal(response.headers.get('content-type'), null);
  assert.equal(response.headers.get('transfer-encoding'), 'chunked');
  assert.throws(() => response.headers.set('test', 'immutable'), TypeError);
  const reader = response.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), completed);
  assert.equal(response.bodyUsed, true);
  let finished = false;
  const cancelled = reader.cancel().then(() => { finished = true; });
  await setImmediate();
  first.write(': late keepalive\n\n');
  await setImmediate();
  assert.equal(finished, false, 'the parser can return the completion before HTTP EOF');
  first.end('data: [DONE]\n\n');
  await cancelled;
  reader.releaseLock();
  await setImmediate(); // Give undici a turn to mark the socket idle.
  const second = await fetch(url, init);
  const copy = second.clone();
  assert.equal(copy.url, url);
  assert.equal(copy.type, second.type);
  assert.deepEqual(await Promise.all([second.text(), copy.text()]), [completed, completed]);
  assert.equal(proxy.requests.length, 1);
  assert.equal(sockets.length, 2);
  assert.equal(sockets[0], sockets[1]);
});

test('the adapter forwards each fetch once and preserves non-SSE, failed and bodyless responses', async () => {
  for (const [status, type] of [[200, 'application/json'], [200, 'text/event-streaming'], [401, 'text/event-stream'], [204, 'text/event-stream']]) {
    const expected = new Response(status === 204 ? null : 'payload', { status, headers: { 'content-type': type } });
    const input = new Request('http://model.invalid');
    const init = { method: 'POST' };
    let calls = 0;
    const fetch = codexFetch((arg, options) => {
      calls++;
      assert.equal(arg, input);
      assert.equal(options, init);
      return expected;
    });
    assert.equal(await fetch(input, init), expected);
    assert.equal(calls, 1);
    assert.equal(expected.bodyUsed, false);
  }
  const failure = new Error('connection failed');
  await assert.rejects(codexFetch(() => Promise.reject(failure))(), error => error === failure);
});

test('missing Content-Type fallback follows the effective request method and exact endpoint path', async () => {
  for (const [method, override, path, mime, status, wrap] of [
    ['POST', undefined, '/codex/responses?turn=one', null, 200, true],
    ['GET', 'post', '/v1/codex/responses', null, 200, true],
    ['POST', 'GET', '/codex/responses', null, 200, false],
    ['POST', undefined, '/codex/responses/archive', null, 200, false],
    ['POST', undefined, '/v1/responses?path=/codex/responses', null, 200, false],
    ['POST', undefined, '/codex/responses', null, 401, false],
    ['POST', undefined, '/codex/responses', '', 200, false],
    ['POST', undefined, '/codex/responses', 'application/json', 200, false],
  ]) {
    const input = new Request('http://model.invalid' + path, { method });
    const original = new Response(Uint8Array.of(42), { headers: mime === null ? {} : { 'content-type': mime }, status });
    const result = await codexFetch(() => original)(input, { method: override });
    assert.equal(result !== original, wrap, `${override ?? method} ${path}, MIME ${mime}, status ${status}`);
    assert.equal(result.headers.get('content-type'), mime);
    assert.equal(await result.text(), '*');
  }
});

test('byte stream respects demand and releases its source reader on EOF', async () => {
  let pulls = 0;
  const source = fixture({ type: 'bytes', pull(c) {
    pulls++;
    c.enqueue(Uint8Array.of(pulls));
    if (pulls === 2) c.close();
  } });
  const response = await source.fetch();
  const reader = response.body.getReader({ mode: 'byob' });
  await setImmediate();
  assert.equal(pulls, 0);
  assert.equal(response.bodyUsed, false);
  assert.deepEqual((await reader.read(new Uint8Array(1))).value, Uint8Array.of(1));
  await setImmediate();
  assert.equal(pulls, 1);
  assert.deepEqual((await reader.read(new Uint8Array(1))).value, Uint8Array.of(2));
  await reader.closed;
  assert.equal(source.body.locked, false);
});

test('an injected default stream preserves pooled chunks and independently mutable clone headers', async () => {
  const chunk = Buffer.from(completed);
  const source = fixture({ pull(c) { c.enqueue(chunk); c.close(); } });
  const response = await source.fetch();
  const clone = response.clone();
  clone.headers.set('test', 'clone');
  assert.equal(response.headers.get('test'), null);
  assert.deepEqual(await Promise.all([response.text(), clone.text()]), [completed, completed]);
  assert.equal(chunk.toString(), completed);
});

test('a stalled tail times out even if source cancellation never settles', { timeout: 2000 }, async () => {
  const signal = new AbortController().signal;
  let cancelled = false;
  const source = fixture({ cancel() { cancelled = true; return new Promise(() => {}); } });
  const response = await source.fetch(signal);
  const start = performance.now();
  await response.body.cancel();
  assert.ok(performance.now() - start >= 250);
  assert.equal(cancelled, true);
  assert.equal(source.body.locked, false);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

test('the byte cap includes a read in flight and stops pulling immediately', async () => {
  const chunkSize = 8192;
  let pulls = 0;
  let cancelled = false;
  const source = fixture({
    pull(c) { pulls++; if (pulls > 1) c.enqueue(new Uint8Array(chunkSize)); },
    cancel() { cancelled = true; },
  });
  const reader = (await source.fetch()).body.getReader();
  const read = reader.read();
  await setImmediate();
  assert.equal(pulls, 1);
  const cancel = reader.cancel();
  source.controller.enqueue(new Uint8Array(chunkSize));
  assert.equal((await read).done, true);
  await cancel;
  assert.equal(pulls, 4);
  assert.equal(cancelled, true);
  assert.equal(source.body.locked, false);
});

test('a byte-stream drain requests only its remaining allowance', async () => {
  const requested = [];
  let cancelled = false;
  const source = fixture({ type: 'bytes', pull(c) {
    const request = c.byobRequest;
    requested.push(request.view.byteLength);
    request.respond(Math.min(20000, request.view.byteLength));
  }, cancel() { cancelled = true; } });
  await (await source.fetch()).body.cancel();
  assert.deepEqual(requested, [32768, 12768]);
  assert.equal(cancelled, true);
  assert.equal(source.body.locked, false);
});

test('explicit reasons and already-aborted signals cancel without a tail read', async () => {
  for (const kind of ['reason', 'null reason', 'init', 'logical']) {
    const init = new AbortController();
    const logical = new AbortController();
    const reason = kind === 'null reason' ? null : new Error(kind);
    if (kind === 'init') init.abort(reason);
    if (kind === 'logical') logical.abort(reason);
    let pulls = 0;
    const reasons = [];
    const source = fixture({ pull() { pulls++; }, cancel(value) { reasons.push(value); } });
    const reader = (await source.fetch(init.signal, logical.signal)).body.getReader();
    await reader.cancel(kind.endsWith('reason') ? reason : undefined);
    assert.deepEqual(reasons, [reason]);
    assert.equal(pulls, 0);
    assert.equal(source.body.locked, false);
  }
});

test('either signal interrupts a pending drain with its abort reason', async () => {
  for (const which of ['init', 'logical']) {
    const signals = { init: new AbortController(), logical: new AbortController() };
    const reasons = [];
    const source = fixture({ cancel(value) { reasons.push(value); } });
    const reader = (await source.fetch(signals.init.signal, signals.logical.signal)).body.getReader();
    const drain = reader.cancel();
    await setImmediate();
    signals[which].abort(new Error(which));
    assert.deepEqual(reasons, [signals[which].signal.reason]);
    await drain;
    assert.equal(source.body.locked, false);
    for (const { signal } of Object.values(signals)) assert.equal(getEventListeners(signal, 'abort').length, 0);
  }
});

test('source errors propagate during streaming and draining and release source locks', async () => {
  for (const drain of [true, false]) {
    const error = new Error('upstream reset');
    const signal = new AbortController().signal;
    const source = fixture();
    const reader = (await source.fetch(signal)).body.getReader();
    const pending = drain ? reader.cancel() : reader.read();
    source.controller.error(error);
    await assert.rejects(pending, cause => cause === error);
    assert.equal(source.body.locked, false);
    assert.equal(getEventListeners(signal, 'abort').length, 0);
  }
});
