import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';
import { wrapCodexAuth } from '../src/oauth.js';

const accountId = 'offline-test-account';
const payload = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: accountId } })).toString('base64');
const access = `header.${payload}.sig`;
const refresh = 'fake-rotated-refresh';
const token = { access_token: access, refresh_token: refresh, expires_in: 3600 };

// Load the real wrapper, worker, and Pi peer. Only the worker's transport module is
// replaced. All worker network traffic terminates at this test's loopback endpoint.
async function fixture(t, handler, { managed = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-scoped-oauth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    requests.push({ path: req.url, body, route: req.headers['x-test-route'] });
    const data = handler(req.url, res);
    if (data) res.end(JSON.stringify(data));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  // Managed installs keep the peer in the host tree (here, the node:test entry point).
  if (!managed) {
    const peerDir = join(dir, 'node_modules', '@earendil-works');
    await mkdir(peerDir, { recursive: true });
    const provider = import.meta.resolve('@earendil-works/pi-ai/providers/openai-codex');
    await symlink(new URL('../../', provider), join(peerDir, 'pi-ai'), 'dir');
  }
  await Promise.all(['oauth.js', 'oauth-worker.js', 'oauth-diagnostics.js', 'i18n.js'].map(name => copyFile(new URL(`../src/${name}`, import.meta.url), join(dir, name))));
  await writeFile(join(dir, 'package.json'), '{"type":"module"}');
  await writeFile(join(dir, 'transport.js'), `
    const originalFetch = globalThis.fetch;
    export function createTransport(route) {
      return {
        fetch(url, options) {
          const target = new URL(url);
          if (target.origin !== 'https://auth.openai.com') throw new Error('Unexpected OAuth origin');
          return originalFetch(${JSON.stringify(origin)} + target.pathname, {
            ...options, headers: { ...options.headers, 'x-test-route': route },
          });
        },
        close() {},
      };
    }
  `);
  const { wrapCodexAuth } = await import(pathToFileURL(join(dir, 'oauth.js')).href);
  return { oauth: route => wrapCodexAuth(openaiCodexProvider().auth, () => route).oauth, requests };
}

function checkCredential(credential, start) {
  assert.deepEqual(Object.keys(credential).sort(), ['access', 'accountId', 'expires', 'refresh', 'type']);
  assert.deepEqual({ ...credential, expires: 0 }, { type: 'oauth', access, refresh, accountId, expires: 0 });
  assert.ok(credential.expires >= start + 3600000 && credential.expires <= Date.now() + 3600000);
}

test('inherit delegates original arguments, promise, and credential resolution', () => {
  const calls = [];
  const result = Promise.resolve({});
  const method = function (...args) { calls.push([this, ...args]); return result; };
  const auth = { oauth: { login: method, refresh: method, toAuth: method, isSubscription: true } };
  const wrapped = wrapCodexAuth(auth, () => undefined);
  const signal = new AbortController().signal;
  const interaction = { signal };
  const options = { getDeviceId() {} };
  const credential = { type: 'oauth', refresh: 'fake' };
  assert.equal(wrapped.oauth.login(interaction, options), result);
  assert.equal(wrapped.oauth.refresh(credential, signal), result);
  assert.equal(wrapped.oauth.toAuth, auth.oauth.toAuth);
  assert.equal(wrapped.oauth.isSubscription, true);
  assert.deepEqual(calls, [[auth.oauth, interaction, options], [auth.oauth, credential, signal]]);
});

test('native browser login exchanges a pasted redirect over the selected route', { timeout: 15000 }, async t => {
  const { oauth, requests } = await fixture(t, () => token);
  const start = Date.now();
  let authUrl;
  const mainFetch = globalThis.fetch;
  const credential = await oauth('direct').login({
    signal: t.signal,
    notify(event) {
      assert.equal(event.type, 'auth_url');
      authUrl = new URL(event.url);
    },
    async prompt(prompt) {
      if (prompt.type === 'select') return 'browser';
      assert.equal(prompt.type, 'manual_code');
      assert.equal(authUrl.searchParams.get('originator'), 'pi-test');
      return `http://localhost:1455/auth/callback?code=browser-code&state=${authUrl.searchParams.get('state')}`;
    },
  }, { agentName: 'pi-test', getDeviceId() { assert.fail('Codex does not use device ID'); } });
  checkCredential(credential, start);
  assert.equal(mainFetch, globalThis.fetch);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/oauth/token');
  assert.equal(requests[0].route, 'direct');
  const form = new URLSearchParams(requests[0].body);
  assert.equal(form.get('grant_type'), 'authorization_code');
  assert.equal(form.get('code'), 'browser-code');
  assert.ok(form.get('code_verifier'));
});

test('managed install uses the host peer for native device login and refresh', { timeout: 15000 }, async t => {
  const { oauth, requests } = await fixture(t, path => {
    if (path.endsWith('/usercode')) return { device_auth_id: 'device-id', user_code: 'TEST-CODE', interval: 1 };
    if (path.endsWith('/deviceauth/token')) return { authorization_code: 'device-code', code_verifier: 'device-verifier' };
    return token;
  }, { managed: true });
  const route = 'http://proxy.invalid:8765';
  const scoped = oauth(route);
  const events = [];
  const start = Date.now();
  const credential = await scoped.login({
    signal: t.signal,
    prompt: async () => 'device_code',
    notify: event => events.push(event),
  });
  checkCredential(credential, start);
  assert.deepEqual(events.map(e => [e.type, e.userCode]), [['device_code', 'TEST-CODE']]);
  checkCredential(await scoped.refresh({ ...credential, refresh: 'fake-old-refresh' }, t.signal), start);
  assert.deepEqual(requests.map(r => r.path), ['/api/accounts/deviceauth/usercode', '/api/accounts/deviceauth/token', '/oauth/token', '/oauth/token']);
  assert.ok(requests.every(r => r.route === route));
  assert.equal(new URLSearchParams(requests[2].body).get('code_verifier'), 'device-verifier');
  assert.equal(new URLSearchParams(requests[3].body).get('refresh_token'), 'fake-old-refresh');
});

test('aborting an active refresh closes the stalled request', { timeout: 15000 }, async t => {
  const started = Promise.withResolvers();
  const { oauth } = await fixture(t, (_path, response) => { started.resolve(response); });
  const controller = new AbortController();
  const result = oauth('direct').refresh({ type: 'oauth', refresh: 'fake' }, controller.signal);
  const failure = assert.rejects(result, { name: 'AbortError' });
  const response = await started.promise;
  const closed = once(response, 'close');
  controller.abort();
  await Promise.all([failure, closed]);
});

test('aborting browser login dismisses the manual-code prompt', { timeout: 15000 }, async t => {
  const { oauth, requests } = await fixture(t, () => token);
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const result = oauth('direct').login({
    signal: controller.signal,
    notify() {},
    async prompt(prompt) {
      if (prompt.type === 'select') return 'browser';
      started.resolve(prompt.signal);
      await once(prompt.signal, 'abort');
      throw new Error('dismissed');
    },
  });
  const failure = assert.rejects(result, { name: 'AbortError' });
  const promptSignal = await started.promise;
  controller.abort();
  await failure;
  assert.equal(promptSignal.aborted, true);
  assert.equal(requests.length, 0);
});

test('production transport sends a scoped refresh through the configured CONNECT proxy', { timeout: 15000 }, async t => {
  const targets = [];
  const proxy = createServer();
  proxy.on('connect', (req, socket) => {
    targets.push(req.url);
    socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => new Promise(resolve => proxy.close(resolve)));
  const route = `http://127.0.0.1:${proxy.address().port}`;
  const auth = wrapCodexAuth(openaiCodexProvider().auth, () => route);
  await assert.rejects(auth.oauth.refresh({ type: 'oauth', refresh: 'fake' }, t.signal), /HTTP CONNECT 403/);
  assert.deepEqual(targets, ['auth.openai.com:443']);
});

test('token endpoint errors retain HTTP status and omit the response body', { timeout: 15000 }, async t => {
  const { oauth } = await fixture(t, (_url, res) => { res.statusCode = 400; return { error: 'invalid_grant', details: 'private-test-value' }; });
  await assert.rejects(oauth('direct').refresh({ refresh: 'fake' }, t.signal), e => /HTTP 400, invalid_grant/.test(e.message) && !e.message.includes('private-test-value'));
});

test('device code unavailable and malformed success responses retain the failing stage', async t => {
  for (const status of [404, 200]) {
    const { oauth } = await fixture(t, (_url, res) => { res.statusCode = status; return { unexpected: 'private-test-value' }; });
    await assert.rejects(oauth('direct').login({ signal: t.signal, prompt: async () => 'device_code', notify() {} }), e =>
      /requesting device code|申请设备码/.test(e.message) && e.message.includes(`HTTP ${status}`) && !e.message.includes('private-test-value'));
  }
});
