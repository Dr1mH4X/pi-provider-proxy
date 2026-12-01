import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { MessageChannel, parentPort, workerData } from 'node:worker_threads';
import { createTransport } from './transport.js';
import { deviceLanguage } from './i18n.js';
import { oauthDiagnostics } from './oauth-diagnostics.js';

const diagnostics = oauthDiagnostics(workerData.operation, deviceLanguage());

const providerSpecifier = '@earendil-works/pi-ai/providers/openai-codex';
const missingPeer = 'Scoped Codex OAuth requires a physical @earendil-works/pi-ai installation accessible from the extension or the Pi CLI';

function resolveProvider(hostEntry) {
  try {
    return import.meta.resolve(providerSpecifier);
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  }
  // Managed installs supply Pi peers via the host loader. Resolve the public ESM
  // export relative to the physical CLI in this worker (the CLI may be a symlink).
  try {
    const parentURL = pathToFileURL(realpathSync(hostEntry)).href;
    const hook = registerHooks({ resolve: (id, context, next) => next(id, { ...context, parentURL }) });
    try {
      return import.meta.resolve(providerSpecifier);
    } finally {
      hook.deregister();
    }
  } catch {
    throw new Error(missingPeer);
  }
}

async function prompt({ signal: promptSignal, ...prompt }) {
  const { port1, port2 } = new MessageChannel();
  try {
    const signal = promptSignal ? AbortSignal.any([promptSignal, workerData.signal]) : workerData.signal;
    signal.throwIfAborted();
    parentPort.postMessage({ type: 'prompt', prompt, reply: port2 }, [port2]);
    const [answer] = await once(port1, 'message', { signal });
    if (answer.cancelled) throw new Error('Login cancelled');
    if (prompt.type === 'select' && answer.value === 'browser') diagnostics.setStage('browser');
    return answer.value;
  } finally {
    // If Pi's callback listener wins, closing the port aborts the pending UI prompt.
    port1.close();
  }
}

async function run() {
  const { operation, route, input, signal } = workerData;
  const { openaiCodexProvider } = await import(resolveProvider(workerData.hostEntry));
  const transport = createTransport(route, { retrySocksHandshake: true });
  try {
    // Pi 1.7.0's Codex OAuth uses global fetch for every token/device request.
    // This worker is private to the operation, including its global object.
    globalThis.fetch = diagnostics.observe(transport.fetch);
    const oauth = openaiCodexProvider().auth.oauth;
    diagnostics.setStage(operation === 'refresh' ? 'refresh' : 'method');
    if (operation === 'refresh') return await oauth.refresh(input, signal);
    const notify = event => parentPort.postMessage({ type: 'notify', event });
    return await oauth.login({ prompt, notify, signal }, input);
  } finally {
    await transport.close();
  }
}

try {
  parentPort.postMessage({ type: 'result', credential: await run() });
} catch (error) {
  const message = error?.message === missingPeer ? missingPeer : diagnostics.error(error);
  parentPort.postMessage({ type: 'error', message });
}
