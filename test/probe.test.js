import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { probeEndpoint } from '../src/routing.js';
import { connectProxy, listen } from './fixtures/transport/servers.js';

test('probe checks the chosen origin through CONNECT without credentials or redirects', async t => {
  const endpoint = http.createServer((req, res) => {
    assert.equal(req.method, 'HEAD');
    assert.equal(req.url, '/');
    assert.equal(req.headers.authorization, undefined);
    res.writeHead(401).end();
  });
  const target = await listen(t, endpoint);
  const url = 'http://some-provider.invalid/v1';
  const proxy = await connectProxy(t, target);
  const result = await probeEndpoint(url, `http://127.0.0.1:${proxy.port}`);
  assert.equal(result.status, 401);
  assert.equal(result.origin, 'http://some-provider.invalid');
  assert.equal(proxy.requests[0].authority, 'some-provider.invalid:80');
  const denied = await connectProxy(t, target, { deny: true });
  const refused = await probeEndpoint(url, `http://127.0.0.1:${denied.port}`);
  assert.equal(refused.status, 407);
});
