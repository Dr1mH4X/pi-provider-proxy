import { Worker } from 'node:worker_threads';
import { transferableAbortController } from 'node:util';

// A separate reply port lets the browser callback dismiss just its own manual-code prompt.
async function answerPrompt(interaction, { prompt, reply }, operationSignal) {
  const dismissed = new AbortController();
  reply.once('close', () => dismissed.abort());
  const signal = AbortSignal.any([dismissed.signal, operationSignal]);
  try {
    const value = await interaction.prompt({ ...prompt, signal });
    if (!signal.aborted) reply.postMessage({ value });
  } catch {
    if (!signal.aborted) reply.postMessage({ cancelled: true });
  } finally {
    reply.close();
  }
}

async function runScoped(operation, route, input, signal, interaction) {
  signal?.throwIfAborted();
  const scope = transferableAbortController();
  const worker = new Worker(new URL('./oauth-worker.js', import.meta.url), {
    workerData: { operation, route, input, signal: scope.signal, hostEntry: process.argv[1] },
    transferList: [scope.signal],
    execArgv: [],
  });

  let onAbort;
  try {
    return await new Promise((resolve, reject) => {
      onAbort = () => {
        scope.abort();
        reject(signal.reason);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      worker.once('error', reject);
      worker.once('exit', code => reject(new Error(`Codex OAuth worker exited before completion (${code})`)));
      worker.on('message', message => {
        if (scope.signal.aborted) return;
        switch (message.type) {
          case 'prompt':
            answerPrompt(interaction, message, scope.signal).catch(reject);
            break;
          case 'notify':
            try { interaction.notify(message.event); } catch (error) { reject(error); }
            break;
          case 'result': resolve(message.credential); break;
          case 'error': reject(new Error(message.message)); break;
        }
      });
    });
  } finally {
    signal?.removeEventListener('abort', onAbort);
    scope.abort();
    // Also releases a loopback listener or stalled socket when cancellation wins the race.
    await worker.terminate();
  }
}

/** Wrap a native Codex ProviderAuth. Resolve the route once per login or refresh. */
export function wrapCodexAuth(auth, getRoute) {
  const oauth = auth.oauth;
  return {
    ...auth,
    oauth: {
      ...oauth,
      login(interaction, options) {
        const route = getRoute();
        if (route === undefined) return oauth.login(interaction, options);
        // agentName is the only LoginOptions field used by Codex. getDeviceId is a callback.
        return runScoped('login', route, { agentName: options?.agentName }, interaction.signal, interaction);
      },
      refresh(credential, signal) {
        const route = getRoute();
        if (route === undefined) return oauth.refresh(credential, signal);
        return runScoped('refresh', route, credential, signal);
      },
    },
  };
}
