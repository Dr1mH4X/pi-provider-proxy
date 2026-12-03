import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { connectProxy, listen } from './fixtures/transport/servers.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = join(root, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
const exec = promisify(execFile);

test('Pi blocks changed built-in and custom protocols and still routes a healthy provider', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-stale-binding-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let staleHits = 0;
  const trapPort = await listen(t, http.createServer((_req, res) => { staleHits++; res.writeHead(400).end(); }));
  const targetPort = await listen(t, http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (req.url.includes(':streamGenerateContent')) {
      const chunk = {
        candidates: [{
          content: { role: 'model', parts: [{ text: 'google still routed' }] },
          finishReason: 'STOP',
          index: 0,
        }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      };
      res.end(`data: ${JSON.stringify(chunk)}\n\n`);
    } else {
      res.end('data: {"id":"ok","choices":[{"index":0,"delta":{"content":"still routed"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    }
  }));
  const proxy = await connectProxy(t, targetPort);
  const changed = { baseUrl: `http://127.0.0.1:${trapPort}/v1`, apiKey: 'fixture', models: [
    { id: 'previous', api: 'openai-responses' }, { id: 'added', api: 'openai-completions' },
  ] };
  const healthy = { baseUrl: 'http://healthy.invalid/v1', apiKey: 'fixture', api: 'openai-completions', models: [{ id: 'sample' }] };
  const googleChanged = { baseUrl: `http://127.0.0.1:${trapPort}/v1beta`, apiKey: 'fixture', models: [
    { id: 'previous', api: 'google-generative-ai' }, { id: 'added', api: 'openai-completions' },
  ] };
  const googleHealthy = { baseUrl: 'http://gemini-healthy.invalid/v1beta', apiKey: 'fixture', api: 'google-generative-ai', models: [{ id: 'sample' }] };
  await writeFile(join(dir, 'models.json'), JSON.stringify({ providers: {
    openai: changed, local: changed, healthy,
    google: googleChanged, 'gemini-local': googleChanged, 'gemini-healthy': googleHealthy,
  } }));
  await writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({
    profiles: { proxy: `http://127.0.0.1:${proxy.port}` },
    bindings: { openai: 'proxy', local: 'proxy', healthy: 'proxy', google: 'proxy', 'gemini-local': 'proxy', 'gemini-healthy': 'proxy' },
  }));
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ retry: { enabled: false } }));
  function invoke(model, extra = []) {
    const result = exec(process.execPath, [cli, '--offline', '--no-extensions', '-e', root, ...extra, '--no-approve', '--no-tools', '--no-session', '--no-mcp', '--api-key', 'fixture', '--model', model, '-p', 'hello'], {
      cwd: dir, timeout: 12000, env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir },
    });
    result.child.stdin.end();
    return result;
  }
  for (const model of [
    'openai/added', 'local/previous', 'local/added',
    'google/added', 'google/gemini-3.8-flash', 'gemini-local/previous', 'gemini-local/added',
  ]) {
    await assert.rejects(invoke(model), error => error.code === 1 && /auth|protocol|协议|拦截/i.test(error.stderr + error.stdout));
  }
  assert.equal(staleHits, 0);
  assert.equal(proxy.requests.length, 0);
  assert.match((await invoke('healthy/sample')).stdout, /still routed/);
  assert.equal(proxy.requests[0].authority, 'healthy.invalid:80');
  assert.match((await invoke('gemini-healthy/sample')).stdout, /google still routed/);
  assert.equal(proxy.requests[1].authority, 'gemini-healthy.invalid:80');

  // Simulate Pi's /model registry refresh after extensions have loaded.
  const initial = { providers: { local: { ...healthy, models: [{ id: 'previous' }] }, healthy } };
  await writeFile(join(dir, 'models.json'), JSON.stringify(initial));
  const refreshExtension = join(dir, 'refresh.mjs');
  await writeFile(refreshExtension, `import {writeFileSync} from 'node:fs';
    export default pi => pi.on('session_start', async (_event, ctx) => {
      writeFileSync(${JSON.stringify(join(dir, 'models.json'))}, ${JSON.stringify(JSON.stringify({ providers: { local: changed, healthy } }))});
      await ctx.modelRegistry.refresh({allowNetwork:false});
    });`);
  await assert.rejects(invoke('local/previous', ['-e', refreshExtension]), error => error.code === 1);
  assert.equal(staleHits, 0);
  assert.equal(proxy.requests.length, 2);

  // Direct registry calls after refresh must use the same fail-closed guard.
  await writeFile(join(dir, 'models.json'), JSON.stringify(initial));
  const directReport = join(dir, 'direct-report.json');
  const directExtension = join(dir, 'direct-refresh.mjs');
  await writeFile(directExtension, `import {writeFileSync} from 'node:fs';
    export default pi => pi.on('session_start', async (_event, ctx) => {
      const result = {};
      try {
        writeFileSync(${JSON.stringify(join(dir, 'models.json'))}, ${JSON.stringify(JSON.stringify({ providers: { local: changed, healthy } }))});
        await ctx.modelRegistry.refresh({allowNetwork:false});
        const model = ctx.modelRegistry.find('local', 'previous');
        const stream = ctx.modelRegistry.streamSimple(model, {messages:[{role:'user', content:'hello', timestamp:Date.now()}]}, {maxRetries:0});
        result.reply = (await stream.result()).stopReason;
      } catch (error) { result.error = error.message; }
      writeFileSync(${JSON.stringify(directReport)}, JSON.stringify(result));
    });`);
  await assert.rejects(invoke('local/previous', ['-e', directExtension]), error => error.code === 1);
  assert.match(JSON.parse(await readFile(directReport, 'utf8')).error, /协议|protocol/i);
  assert.equal(staleHits, 0);
  assert.equal(proxy.requests.length, 2);
});
