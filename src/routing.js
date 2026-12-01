import { createTransport } from './transport.js';
import { problem } from './config.js';

// Each logical stream owns its connections through retries and body consumption.
// Editing/deleting a profile can therefore never disrupt an existing stream.
export function routedStream(delegate, getRoute) {
  return (model, transcript, options) => {
    const route = getRoute();
    if (route === undefined) return delegate(model, transcript, options);
    const transport = createTransport(route);
    try {
      const stream = delegate(model, transcript, {
        ...options, fetch: transport.fetch,
        ...(model.api === 'openai-codex-responses' ? { transport: 'sse' } : {}),
      });
      const retire = () => transport.close().catch(() => {});
      stream.result().then(retire, retire);
      return stream;
    } catch (error) {
      void transport.close().catch(() => {});
      throw error;
    }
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
  const signal = AbortSignal.timeout(6000);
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
