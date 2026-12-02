import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { connectProxy, listen } from './fixtures/transport/servers.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = join(root, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');

test('proxy composition preserves a provider registered by another extension', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-provider-composition-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const headers = [];
  const target = createServer((req, res) => {
    headers.push(req.headers);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"id":"ok","choices":[{"index":0,"delta":{"content":"composed"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  const port = await listen(t, target);
  const proxy = await connectProxy(t, port);
  await writeFile(join(dir, 'models.json'), JSON.stringify({ providers: {
    local: { baseUrl: 'http://local.invalid/v1', api: 'openai-completions', apiKey: 'fixture', models: [{ id: 'sample' }] },
  } }));
  await writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({
    profiles: { proxy: `http://127.0.0.1:${proxy.port}` }, bindings: { local: 'proxy' },
  }));
  const first = join(dir, 'first.mjs');
  const report = join(dir, 'report.json');
  await writeFile(first, `import { writeFileSync } from 'node:fs';
    import { getApiProvider } from '@earendil-works/pi-ai/compat';
    const model = { id: 'sample', api: 'openai-completions', provider: 'local', baseUrl: 'http://local.invalid/v1',
      name: 'sample', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 16384 };
    const delegate = getApiProvider('openai-completions').streamSimple;
    const streamSimple = (model, context, options) => delegate(model, context, {
      ...options, headers: { ...options?.headers, 'x-extension-marker': 'yes' },
    });
    export default pi => { pi.registerProvider({ id: 'local', name: 'local', baseUrl: model.baseUrl,
      getModels: () => [model], getAllModels: () => [model],
      auth: { apiKey: { name: 'API key', check: async () => undefined,
        resolve: async () => ({ auth: { apiKey: 'fixture' } }), login: async () => ({ type: 'api_key', key: 'fixture' }) } },
      stream: streamSimple, streamSimple,
    });
    pi.on('session_start', async (_event, ctx) => {
      try {
        const stream = ctx.modelRegistry.streamSimple(ctx.model, { messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }] }, { maxRetries: 0 });
        writeFileSync(${JSON.stringify(report)}, JSON.stringify({ reason: (await stream.result()).stopReason }));
      } catch (error) { writeFileSync(${JSON.stringify(report)}, JSON.stringify({ error: error.message })); }
    });
  };`);
  const child = promisify(execFile)(process.execPath, [cli, '--offline', '--no-session', '--no-approve',
    '--no-extensions', '-e', first, '-e', root, '--no-mcp', '--no-tools', '--mode', 'rpc', '--model', 'local/sample'], {
    cwd: dir, env: { PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir }, timeout: 15000,
  });
  child.child.stdin.end('{"type":"get_commands","id":"check"}\n');
  await child;
  assert.deepEqual(JSON.parse(await readFile(report, 'utf8')), { reason: 'stop' });
  assert.equal(headers[0]['x-extension-marker'], 'yes');
  assert.equal(proxy.requests[0].authority, 'local.invalid:80');
});
