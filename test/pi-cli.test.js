import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { connectProxy, socksProxy, listen } from './fixtures/transport/servers.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = join(root, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
const run = promisify(execFile);
const access = `fake.${Buffer.from(JSON.stringify({'https://api.openai.com/auth': {chatgpt_account_id:'test-account'}})).toString('base64url')}.sig`;

test('Pi CLI loads local package and streams through each provider’s own proxy', {timeout: 45000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-proxy-cli-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const hits = [];
  const server = createServer((req, res) => {
    hits.push({ path: req.url, authorization: req.headers.authorization, apiKey: req.headers['x-goog-api-key'] });
    res.writeHead(200, {'content-type':'text/event-stream'});
    if (req.url.includes('/codex/responses')) {
      const response = { id:'resp_offline', status:'completed', output:[], usage:{input_tokens:0, output_tokens:0, total_tokens:0} };
      res.end(`data: ${JSON.stringify({type:'response.completed', response})}\n\n`);
    } else if (req.url.includes(':streamGenerateContent')) {
      const chunk = {
        candidates: [{
          content: { role: 'model', parts: [{ text: 'offline gemini reply' }] },
          finishReason: 'STOP',
          index: 0,
        }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      };
      res.end(`data: ${JSON.stringify(chunk)}\n\n`);
    } else {
      const chunk = { id:'offline', object:'chat.completion.chunk', choices:[{index:0, delta:{role:'assistant', content:'offline reply'},finish_reason:'stop'}] };
      res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    }
  });
  const port = await listen(t, server);
  const socks = await socksProxy(t, port, { auth: true });
  const http = await connectProxy(t, port);
  const models = { providers: {
    'openai-codex': {baseUrl:'http://codex.test.invalid/backend-api'},
    google: {baseUrl:'http://google.test.invalid/v1beta', apiKey:'fixture'},
    ollama: {baseUrl:'http://ollama.test.invalid/v1', api:'openai-completions', apiKey:'fixture', models:[{id:'offline'}]},
  }};
  await writeFile(join(dir, 'models.json'), JSON.stringify(models));
  await writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({profiles: {s:`socks5h://fixture:local%40password@127.0.0.1:${socks.port}`, h:`http://127.0.0.1:${http.port}`}, bindings:{'openai-codex':'s', google:'h', ollama:'h'}}));
  await writeFile(join(dir, 'auth.json'), JSON.stringify({'openai-codex': {type:'oauth',access,refresh:'fixture',expires:Date.now()+3600000,accountId:'test-account'}}));
  const invoke = model => {
    const result = run(process.execPath, [cli, '--offline', '--no-extensions','-e',root,'--no-approve','--no-mcp','--no-tools','--no-session','--model',model,'-p','hello'], {
      cwd:dir, timeout:20000, env:{ PATH:process.env.PATH, HOME:dir, PI_CODING_AGENT_DIR:dir, LANG:'en_US.UTF-8' },
    });
    result.child.stdin.end();
    return result;
  };
  const [local, codex, google] = await Promise.all([
    invoke('ollama/offline'),
    invoke('openai-codex/gpt-5.4'),
    invoke('google/gemini-3.8-flash'),
  ]);
  assert.match(local.stdout, /offline reply/);
  assert.match(google.stdout, /offline gemini reply/);
  assert.doesNotMatch(codex.stderr, /failed to load extension/i);
  assert.doesNotMatch(google.stderr, /failed to load extension/i);
  assert.ok(http.requests.some(r => r.authority === 'ollama.test.invalid:80'));
  assert.ok(http.requests.some(r => r.authority === 'google.test.invalid:80'));
  assert.ok(socks.requests.some(r => r.host === 'codex.test.invalid' && r.username === 'fixture' && r.password === 'local@password'));
  assert.ok(hits.some(r => r.path.endsWith('/codex/responses') && r.authorization === `Bearer ${access}`));
  assert.ok(hits.some(r => r.path.includes('/v1beta/models/gemini-3.8-flash:streamGenerateContent') && r.apiKey === 'fixture'));

  // Force Pi itself to refresh a stored subscription, with a proxy that denies CONNECT.
  const refusingProxy = await connectProxy(t, port, { deny: true });
  await writeFile(join(dir, 'auth.json'), JSON.stringify({'openai-codex': {type:'oauth', access, refresh:'expired-fixture', expires:1, accountId:'test-account'}}));
  await writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({profiles:{h:`http://127.0.0.1:${refusingProxy.port}`},bindings:{'openai-codex':'h'}}));
  await writeFile(join(dir, 'settings.json'), JSON.stringify({retry:{enabled:false}}));
  const count = hits.length;
  await assert.rejects(invoke('openai-codex/gpt-5.4'));
  assert.ok(refusingProxy.requests.some(r => r.authority === 'auth.openai.com:443'));
  assert.equal(hits.length, count);
});
