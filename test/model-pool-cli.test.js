import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createZstdDecompress } from 'node:zlib';
import { listen, socksProxy } from './fixtures/transport/servers.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = join(root, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
const exec = promisify(execFile);

async function runRegistryTurns(t, { proxyPort, providers, auth, turns, scheme = 'socks5h' }) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-model-pool-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'models.json'), JSON.stringify({ providers }));
  if (auth) await writeFile(join(dir, 'auth.json'), JSON.stringify(auth));
  await writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({
    profiles: { shared: `${scheme}://127.0.0.1:${proxyPort}` },
    bindings: Object.fromEntries(Object.keys(providers).map(provider => [provider, 'shared'])),
  }));
  const report = join(dir, 'replies.json');
  const fixture = join(dir, 'registry-streams.mjs');
  await writeFile(fixture, `
    import { setImmediate } from 'node:timers/promises';
    import { writeFileSync } from 'node:fs';
    export default pi => pi.on('session_start', async (_event, { modelRegistry }) => {
      const replies = [];
      try {
        for (const turn of ${JSON.stringify(turns)}) {
          const model = modelRegistry.find(turn.provider, turn.model);
          if (!model) throw new Error('Missing fixture model ' + turn.provider + '/' + turn.model);
          const context = { messages: [{ role: 'user', content: turn.prompt, timestamp: Date.now() }] };
          const stream = modelRegistry[turn.method](model, context, { maxRetries: 0 });
          let text = '';
          for await (const event of stream) {
            if (event.type === 'text_delta') text += event.delta;
          }
          const reply = await stream.result();
          if (reply.stopReason !== 'stop') throw new Error(turn.prompt + ': ' + (reply.errorMessage ?? reply.stopReason));
          replies.push(text);
          // Let the HTTP client mark the consumed response's connection idle before the next turn.
          await setImmediate();
        }
      } catch (error) { replies.push({ error: String(error) }); }
      writeFileSync(${JSON.stringify(report)}, JSON.stringify(replies));
    });`);
  const child = exec(process.execPath, [cli, '--offline', '--no-session', '--no-approve', '--no-extensions', '-e', root,
    '-e', fixture, '--no-mcp', '--no-tools', '--mode', 'rpc', '--model', `${turns[0].provider}/${turns[0].model}`], {
    cwd: dir, env: { PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir }, timeout: 20000,
  });
  child.child.stdin.end('{"type":"get_commands","id":"check"}\n');
  await child;

  assert.deepEqual(JSON.parse(await readFile(report, 'utf8')), turns.map(turn => `reply to ${turn.prompt}`));
}

test('Pi registry streams reuse one SOCKS5H tunnel per provider on a shared profile', { timeout: 30000 }, async t => {
  const hits = [];
  const target = createServer(async (req, res) => {
    const body = await json(req);
    const content = body.messages.at(-1).content;
    const prompt = typeof content === 'string' ? content : content[0].text;
    hits.push({ method: req.method, path: req.url, model: body.model, prompt, stream: body.stream, socket: req.socket });
    const chunk = { id: prompt, choices: [{ index: 0, delta: { content: `reply to ${prompt}` }, finish_reason: 'stop' }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  const socks = await socksProxy(t, await listen(t, target));
  const baseUrl = 'http://model-pool.invalid/v1';
  const providers = {
    deepseek: { baseUrl, apiKey: 'fixture' },
    custom: { baseUrl, apiKey: 'fixture', models: [{ id: 'custom-model', api: 'openai-completions' }] },
  };
  const order = ['deepseek', 'deepseek', 'deepseek', 'custom', 'custom', 'deepseek', 'deepseek', 'deepseek'];
  const turns = order.map((provider, i) => ({
    provider, model: provider === 'deepseek' ? 'deepseek-flash' : 'custom-model',
    method: i % 2 === 0 ? 'stream' : 'streamSimple', prompt: `turn-${i + 1}`,
  }));
  await runRegistryTurns(t, { proxyPort: socks.port, providers, turns });
  assert.deepEqual(hits.map(({ socket, ...request }) => request), turns.map(({ model, prompt }) => ({
    method: 'POST', path: '/v1/chat/completions', model, prompt, stream: true,
  })));
  assert.equal(socks.connections, 2, 'each provider should establish exactly one SOCKS connection');
  assert.deepEqual(socks.requests.map(({ type, host, port }) => [type, host, port]), [
    [3, 'model-pool.invalid', 80], [3, 'model-pool.invalid', 80],
  ]);
  const socketsFor = model => new Set(hits.filter(hit => hit.model === model).map(hit => hit.socket));
  const native = socketsFor('deepseek-flash');
  const custom = socketsFor('custom-model');
  assert.equal(native.size, 1, 'both native stream methods should reuse a tunnel across six turns');
  assert.equal(custom.size, 1, 'the models.json provider should reuse its tunnel');
  assert.notEqual([...native][0], [...custom][0], 'providers on the same profile should have separate tunnels');
});

test('Pi Google registry streams reuse one SOCKS5H tunnel per provider on a shared profile', { timeout: 30000 }, async t => {
  const hits = [];
  const target = createServer(async (req, res) => {
    const body = await json(req);
    const prompt = body.contents.at(-1).parts[0].text;
    hits.push({
      method: req.method,
      path: req.url,
      apiKey: req.headers['x-goog-api-key'],
      prompt,
      socket: req.socket,
    });
    const chunk = {
      candidates: [{
        content: { role: 'model', parts: [{ text: `reply to ${prompt}` }] },
        finishReason: 'STOP',
        index: 0,
      }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify(chunk)}\n\n`);
  });
  const socks = await socksProxy(t, await listen(t, target));
  const baseUrl = 'http://model-pool.invalid/v1beta';
  const providers = {
    google: { baseUrl, apiKey: 'fixture' },
    'gemini-custom': { baseUrl, apiKey: 'fixture', models: [{ id: 'custom-gemini', api: 'google-generative-ai' }] },
  };
  const order = ['google', 'google', 'gemini-custom', 'gemini-custom', 'google', 'google'];
  const turns = order.map((provider, i) => ({
    provider,
    model: provider === 'google' ? 'gemini-3.8-flash' : 'custom-gemini',
    method: i % 2 === 0 ? 'stream' : 'streamSimple',
    prompt: `turn-${i + 1}`,
  }));
  await runRegistryTurns(t, { proxyPort: socks.port, providers, turns });
  assert.deepEqual(hits.map(({ socket, ...request }) => request), turns.map(({ model, prompt }) => ({
    method: 'POST',
    path: `/v1beta/models/${model}:streamGenerateContent?alt=sse`,
    apiKey: 'fixture',
    prompt,
  })));
  assert.equal(socks.connections, 2, 'each Google provider should establish exactly one SOCKS connection');
  assert.deepEqual(socks.requests.map(({ type, host, port }) => [type, host, port]), [
    [3, 'model-pool.invalid', 80], [3, 'model-pool.invalid', 80],
  ]);
  const socketsFor = model => new Set(hits.filter(hit => hit.path.includes(`/models/${model}:`)).map(hit => hit.socket));
  const native = socketsFor('gemini-3.8-flash');
  const custom = socketsFor('custom-gemini');
  assert.equal(native.size, 1, 'both native stream methods should reuse a tunnel across four turns');
  assert.equal(custom.size, 1, 'the custom google-generative-ai provider should reuse its tunnel');
  assert.notEqual([...native][0], [...custom][0], 'providers on the same profile should have separate tunnels');
});

test('Pi Codex streams use local DNS and reuse a SOCKS5 tunnel when response.completed precedes HTTP EOF', { timeout: 30000 }, async t => {
  const hits = [];
  const target = createServer(async (req, res) => {
    const body = await json(req.headers['content-encoding'] === 'zstd' ? req.pipe(createZstdDecompress()) : req);
    const prompt = body.input.at(-1).content[0].text;
    hits.push([req.method, req.url, body.model, body.stream, prompt]);
    const text = `reply to ${prompt}`;
    const item = { id: `msg_${prompt}`, type: 'message', role: 'assistant', content: [] };
    const completedItem = { ...item, status: 'completed', content: [{ type: 'output_text', text }] };
    const events = [
      { type: 'response.output_item.added', output_index: 0, item },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text },
      { type: 'response.output_item.done', output_index: 0, item: completedItem },
      { type: 'response.completed', response: { id: `resp_${prompt}`, status: 'completed', output: [completedItem] } },
    ];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
    // Pi finishes parsing at response.completed while the HTTP body is still open.
    const timer = setTimeout(() => res.end('data: [DONE]\n\n'), 50);
    res.once('close', () => clearTimeout(timer));
  });
  const socks = await socksProxy(t, await listen(t, target));
  const provider = 'openai-codex';
  const model = 'fixture-codex';
  const providers = { [provider]: { baseUrl: 'http://localhost/backend-api', models: [{ id: model, api: 'openai-codex-responses' }] } };
  const claim = { 'https://api.openai.com/auth': { chatgpt_account_id: 'test-account' } };
  const access = `fake.${Buffer.from(JSON.stringify(claim)).toString('base64url')}.sig`;
  const auth = { [provider]: { type: 'oauth', access, refresh: 'fixture', accountId: 'test-account', expires: Date.now() + 3600000 } };
  const turns = ['stream', 'streamSimple', 'stream'].map((method, i) => ({ provider, model, method, prompt: `codex-${i + 1}` }));
  await runRegistryTurns(t, { proxyPort: socks.port, providers, auth, turns, scheme: 'socks5' });
  assert.deepEqual(hits, turns.map(({ prompt }) => ['POST', '/backend-api/codex/responses', model, true, prompt]));
  assert.equal(socks.connections, 1, 'sequential Codex responses should reuse the tunnel after the trailing SSE data');
  assert.equal(socks.requests.length, 1);
  const [request] = socks.requests;
  assert.equal(request.port, 80);
  assert.ok([1, 4].includes(request.type), 'the client must send a resolved IP in SOCKS5 mode');
  assert.ok(['127.0.0.1', '00000000000000000000000000000001'].includes(request.host));
});
