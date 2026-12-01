import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { connectProxy, listen, socksProxy } from './fixtures/transport/servers.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = join(root, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
const exec = promisify(execFile);

test('Pi routes usage, compatibility completions and native HTTP through the selected model', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-follow-model-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const origins = [];
  const target = createServer((request, response) => {
    origins.push([request.headers.host, request.url]);
    if (request.url.endsWith('/codex/responses')) {
      const completed = { id: 'fixture', status: 'completed', output: [], usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify({ type: 'response.completed', response: completed })}\n\n`);
    } else response.end('usage-fixture');
  });
  // Observe the default Codex WebSocket attempt as well as its normal SSE fallback.
  const upgrades = [];
  target.on('upgrade', (request, socket) => {
    upgrades.push(request.headers.host);
    socket.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  });
  const targetPort = await listen(t, target);
  const socks = await socksProxy(t, targetPort);
  const http = await connectProxy(t, targetPort);
  const custom = { baseUrl: 'http://other.invalid/v1', api: 'openai-completions', apiKey: 'fixture', models: [{ id: 'fixture' }] };
  await writeFile(join(dir, 'models.json'), JSON.stringify({ providers: {
    'openai-codex': { baseUrl: 'http://codex.invalid/backend-api' }, other: custom,
  } }));
  const claim = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'test' } })).toString('base64url');
  const access = `fake.${claim}.sig`;
  await writeFile(join(dir, 'auth.json'), JSON.stringify({ 'openai-codex': {
    type: 'oauth', access, refresh: 'fixture', accountId: 'test', expires: Date.now() + 3600000,
  } }));
  await writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({ followModel: true,
    profiles: { first: `socks5h://127.0.0.1:${socks.port}`, second: `http://127.0.0.1:${http.port}` },
    bindings: { 'openai-codex': 'first', other: 'second' },
  }));
  const fixture = join(dir, 'network-check.mjs');
  const report = join(dir, 'report.json');
  await writeFile(fixture, `
    import { writeFileSync } from 'node:fs';
    import http from 'node:http';
    import { completeSimple } from '@earendil-works/pi-ai/compat';
    export default pi => {
      let switchStatus;
      pi.on('model_select', async event => {
        if (event.model.provider === 'other') {
          switchStatus = await (await fetch('http://during-switch.invalid/usage')).text();
        }
      });
      pi.on('session_start', async (_event, ctx) => {
      const result = {};
      try {
        result.provider = ctx.model.provider;
        result.usage = await (await fetch('http://usage.invalid/backend-api/wham/usage')).text();
        const reply = await completeSimple(ctx.model, { messages: [{ role: 'user', content: 'title', timestamp: Date.now() }] },
          { apiKey: ${JSON.stringify(access)}, maxRetries: 0, websocketConnectTimeoutMs: 2500, signal: AbortSignal.timeout(6500) });
        result.naming = reply.stopReason;
        if (reply.errorMessage) result.namingError = reply.errorMessage;
        result.switched = await pi.setModel(ctx.modelRegistry.find('other', 'fixture'));
        result.duringSwitch = switchStatus;
        result.afterSwitch = await (await fetch('http://second.invalid/usage')).text();
        result.native = await new Promise((resolve, reject) => {
          http.get('http://native.invalid/status', res => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject);
        });
      } catch (error) { result.error = String(error); }
      writeFileSync(${JSON.stringify(report)}, JSON.stringify(result));
    }); };`);
  // Consumer deliberately comes first and awaits its fetch inside each event.
  const child = exec(process.execPath, [cli, '--offline', '--no-session', '--no-approve', '--no-extensions', '-e', fixture, '-e', root,
    '--no-mcp', '--no-tools', '--mode', 'rpc', '--model', 'openai-codex/gpt-5.4'], {
    cwd: dir, env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir }, timeout: 20000,
  });
  child.child.stdin.end('{"type":"get_commands","id":"check"}\n');
  await child;
  const result = JSON.parse(await readFile(report, 'utf8'));
  assert.deepEqual(result, { provider: 'openai-codex', usage: 'usage-fixture', naming: 'stop', switched: true, duringSwitch: 'usage-fixture', afterSwitch: 'usage-fixture', native: 200 });
  assert.deepEqual(new Set(socks.requests.map(r => r.host)), new Set(['usage.invalid', 'codex.invalid']));
  assert.deepEqual(new Set(http.requests.map(r => r.authority)), new Set(['during-switch.invalid:80', 'second.invalid:80', 'native.invalid:80']));
  assert.deepEqual(upgrades, ['codex.invalid']);
  assert.ok(origins.some(([host, path]) => host === 'codex.invalid' && path.endsWith('/codex/responses')));
});
