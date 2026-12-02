import { createTransport, SOCKS_HANDSHAKE_TIMEOUT_MS } from './transport.js';
import { problem } from './config.js';
import { codexFetch } from './codex-sse.js';

// The stream lease covers retries and all response events. Once a binding is
// retired, only streams that already hold its transport may keep using it.
export function createModelRoutes(resolveRoute, followsModelRoute = () => false) {
  const pools = new Map();
  let disposed = false;

  function closeIfIdle(entry) {
    if (entry.retired && entry.users === 0) void entry.transport.close().catch(() => {});
  }

  function retire(id) {
    const entry = pools.get(id);
    if (!entry) return;
    pools.delete(id);
    entry.retired = true;
    closeIfIdle(entry);
  }

  function currentRoute(id) {
    let route;
    try { route = resolveRoute(id); }
    catch (error) { retire(id); throw error; }
    const entry = pools.get(id);
    if (entry && entry.route !== route) retire(id);
    return route;
  }

  function wrap(id, delegate) {
    return (model, transcript, options) => {
      if (disposed) throw new Error('Model proxy session is closed.');
      const route = currentRoute(id);
      if (route === undefined) return delegate(model, transcript, options);
      let entry = pools.get(id);
      if (!entry) {
        entry = { route, transport: createTransport(route, { modelPool: true }), users: 0, retired: false };
        pools.set(id, entry);
      }
      entry.users++;
      const release = () => { entry.users--; closeIfIdle(entry); };
      try {
        const codex = model.api === 'openai-codex-responses';
        const useSse = codex && !followsModelRoute();
        const stream = delegate(model, transcript, {
          ...options,
          fetch: codex ? codexFetch(entry.transport.fetch, options?.signal) : entry.transport.fetch,
          ...(useSse ? { transport: 'sse' } : {}),
        });
        stream.result().then(release, release);
        return stream;
      } catch (error) { release(); throw error; }
    };
  }

  return {
    wrap, retire,
    refresh() {
      for (const id of pools.keys()) {
        try { currentRoute(id); } catch { /* Next request reports the configuration error. */ }
      }
    },
    dispose() {
      disposed = true;
      for (const entry of pools.values()) {
        entry.retired = true;
        void entry.transport.close().catch(() => {});
      }
      pools.clear();
    },
  };
}

export async function probeEndpoint(endpoint, route) {
  let origin;
  try {
    const url = new URL(endpoint);
    if (!['https:', 'http:'].includes(url.protocol)) throw new Error();
    origin = url.origin;
  } catch { throw problem('NO_ENDPOINT'); }
  const transport = route === undefined ? undefined : createTransport(route);
  const signal = AbortSignal.timeout(route?.startsWith('socks5') ? SOCKS_HANDSHAKE_TIMEOUT_MS + 5000 : 6000);
  const start = performance.now();
  try {
    const response = await (transport?.fetch ?? globalThis.fetch)(origin, {
      method: 'HEAD', redirect: 'manual', signal,
    });
    await response.body?.cancel();
    return { origin, status: response.status, elapsedMs: Math.round(performance.now() - start) };
  } catch (error) {
    if (signal.aborted) throw problem('PROBE_TIMEOUT');
    for (let cause = error; cause; cause = cause.cause) {
      if (cause.code === 'UND_ERR_ABORTED' && /^Proxy response \(407\)/.test(cause.message)) {
        return { origin, status: 407, elapsedMs: Math.round(performance.now() - start) };
      }
    }
    throw problem('PROBE_FAILED');
  } finally { await transport?.close(); }
}
