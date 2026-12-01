import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { connectProxy, listen } from './fixtures/transport/servers.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = join(root, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
const driver = join(root, 'test/fixtures/tui-reload.py');
const run = promisify(execFile);

// Each phase uses a fresh origin so an existing CONNECT tunnel cannot mask a route change.
const observer = `import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAgentDir } from '@earendil-works/pi-coding-agent';

export default function (pi) {
  async function observe(phase, ctx) {
    let result;
    try {
      const response = await fetch('http://' + phase + '.invalid/probe', { signal: AbortSignal.timeout(4000) });
      result = await response.text();
    } catch (error) {
      result = String(error.cause || error);
    }
    ctx.ui.notify('probe finished ' + phase + ' ' + result, 'info');
  }
  let idleProbe;
  pi.on('session_start', (event, ctx) => {
    if (event.reason === 'reload') {
      idleProbe = () => { void observe('idle', ctx); };
      process.once('SIGUSR2', idleProbe);
    } else ctx.ui.notify('reload test ready', 'info');
  });
  pi.on('session_shutdown', () => {
    if (idleProbe) process.off('SIGUSR2', idleProbe);
  });
  pi.registerCommand('observe', { handler: (phase, ctx) => observe(phase, ctx) });
  pi.registerCommand('clear-binding', { async handler(_args, ctx) {
    writeFileSync(join(getAgentDir(), 'provider-proxy.json'), JSON.stringify({ profiles: {}, bindings: {} }));
    await ctx.reload();
  } });
  pi.registerCommand('check-unbound-model', { async handler(_args, ctx) {
    try {
      const stream = ctx.modelRegistry.streamSimple(ctx.model, {
        messages: [{ role: 'user', content: 'fixture', timestamp: Date.now() }],
      }, { maxRetries: 0, signal: AbortSignal.timeout(4000) });
      const reply = await stream.result();
      if (reply.stopReason !== 'stop') throw new Error(reply.errorMessage ?? reply.stopReason);
      ctx.ui.notify('unbound model replied', 'info');
    } catch (error) { ctx.ui.notify('unbound model failed ' + error.message, 'error'); }
  } });
}`;

test('TUI /reload refreshes the session proxy and releases removed model bindings', {
  skip: process.platform === 'win32' && 'requires a POSIX PTY', timeout: 45000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-tui-reload-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const originRequests = [];
  const origin = createServer((req, res) => {
    originRequests.push(req.headers.host + req.url);
    if (req.url === '/v1/chat/completions') {
      req.resume();
      const chunk = { id: 'fixture', choices: [{ index: 0, delta: { content: 'fixture' }, finish_reason: 'stop' }] };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    } else res.end('fixture');
  });
  const port = await listen(t, origin);
  const modelProxy = await connectProxy(t, port);
  const defaultProxy = await connectProxy(t, port, { deny: true });
  const fixture = join(dir, 'observer.mjs');
  await writeFile(fixture, observer);
  await writeFile(join(dir, 'models.json'), JSON.stringify({
    providers: { deepseek: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'fixture' } },
  }));
  await writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({
    followModel: true, profiles: { test: `http://127.0.0.1:${modelProxy.port}` }, bindings: { deepseek: 'test' },
  }));

  try {
    await run('python3', [driver, process.execPath, cli, '--offline', '--no-session', '--no-approve',
      '--no-extensions', '-e', root, '-e', fixture, '--no-mcp', '--no-tools', '--model', 'deepseek/deepseek-flash'], {
      cwd: dir, timeout: 35000, env: {
        PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir, TERM: 'xterm-256color', LANG: 'C',
        HTTP_PROXY: `http://127.0.0.1:${defaultProxy.port}`, NO_PROXY: '127.0.0.1',
      },
    });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 77) return t.skip('requires Python 3 with POSIX PTY support');
    throw error;
  }

  const phases = ['startup', 'idle', 'command'];
  assert.deepEqual({
    modelProxy: modelProxy.requests.map(r => r.authority),
    defaultProxy: defaultProxy.requests.map(r => r.authority),
    origin: originRequests,
  }, {
    modelProxy: phases.map(phase => `${phase}.invalid:80`), defaultProxy: [],
    origin: [...phases.map(phase => `${phase}.invalid/probe`), `127.0.0.1:${port}/v1/chat/completions`],
  });
});
