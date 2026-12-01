const TAIL_TIMEOUT_MS = 350;
const TAIL_BYTE_LIMIT = 32 * 1024;

async function drainTail(reader, pendingRead, signals, byteBody) {
  // Cancelling a Web Streams reader settles its pending reads immediately, even
  // if the underlying source takes longer to finish its own cancellation.
  const stop = reason => { void reader.cancel(reason).catch(() => {}); };
  const onAbort = event => stop(event.target.reason);
  const deadline = performance.now() + TAIL_TIMEOUT_MS;
  const timer = setTimeout(stop, TAIL_TIMEOUT_MS);
  try {
    for (const signal of signals) signal.addEventListener('abort', onAbort, { once: true });
    let remaining = TAIL_BYTE_LIMIT;
    if (pendingRead) {
      const { done, value } = await pendingRead;
      if (done) return;
      remaining -= value.byteLength;
    }
    // Fetch byte streams accept a caller-sized buffer. Even a large queued
    // chunk can supply at most the remaining budget to a new drain read.
    let buffer;
    if (byteBody && remaining > 0) {
      reader.releaseLock();
      reader = byteBody.getReader({ mode: 'byob' });
      buffer = new ArrayBuffer(remaining);
    }
    while (remaining > 0 && performance.now() < deadline) {
      const { done, value } = buffer
        ? await reader.read(new Uint8Array(buffer, 0, remaining))
        : await reader.read();
      if (done) return;
      remaining -= value.byteLength;
      if (buffer) buffer = value.buffer;
    }
    stop();
  } finally {
    clearTimeout(timer);
    for (const signal of signals) signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

function codexBody(body, signals) {
  // Undici supplies a byte stream. An injected fetch may supply a default
  // stream whose chunks (such as pooled Buffers) must not be transferred.
  let type;
  try {
    body.getReader({ mode: 'byob' }).releaseLock();
    type = 'bytes';
  } catch { /* Default streams only support a default reader. */ }
  const reader = body.getReader();
  let pendingRead;
  let cancelling = false;
  return new ReadableStream({
    type,
    start(controller) {
      reader.closed.then(async () => {
        // A last read may deliver bytes in the same turn that the source closes.
        await pendingRead;
        if (cancelling) return;
        try {
          controller.close();
          controller.byobRequest?.respond(0);
        } catch (error) { controller.error(error); } // e.g. a partial BYOB element at EOF
        finally { reader.releaseLock(); }
      }, error => {
        if (cancelling) return;
        controller.error(error);
        reader.releaseLock();
      });
    },
    async pull(controller) {
      pendingRead = reader.read();
      try {
        const { done, value } = await pendingRead;
        if (!done && !cancelling) controller.enqueue(value);
      } finally { pendingRead = undefined; }
    },
    async cancel(reason) {
      cancelling = true;
      const aborted = signals.find(signal => signal.aborted);
      if (reason === undefined && !aborted) {
        return drainTail(reader, pendingRead, signals, type === 'bytes' ? body : undefined);
      }
      try { await reader.cancel(reason !== undefined ? reason : aborted.reason); }
      finally { reader.releaseLock(); }
    },
  }, { highWaterMark: 0 }); // Pull only when the consumer requests bytes.
}

function withFetchMetadata(wrapped, original) {
  // Response's public constructor cannot set these fetch-owned properties. Keep
  // the original header guard (network response headers are immutable).
  const clone = wrapped.clone.bind(wrapped);
  Object.defineProperties(wrapped, {
    url: { value: original.url },
    redirected: { value: original.redirected },
    type: { value: original.type },
    headers: { value: original.headers },
    clone: { value: () => withFetchMetadata(clone(), original) },
  });
  return wrapped;
}

function isCodexSse(response, input, init) {
  if (!response.ok || !response.body) return false;
  const mime = response.headers.get('content-type');
  if (mime !== null) return /^text\/event-stream\s*(?:;|$)/i.test(mime);
  // Pi treats successful POSTs to its Codex responses endpoint as SSE even
  // when the server omits Content-Type. Match the requested path, ignoring query.
  const method = init?.method ?? input?.method ?? 'GET';
  return method.toUpperCase() === 'POST' &&
    URL.parse(input?.url ?? input)?.pathname.endsWith('/codex/responses');
}

/** Fetch adapter for a single Codex model stream. Pi passes its header signal
 * to fetch and separately uses the logical request signal in the SSE parser. */
export function codexFetch(baseFetch, logicalSignal) {
  return async (input, init) => {
    const response = await baseFetch(input, init);
    if (!isCodexSse(response, input, init)) return response;

    const signals = [...new Set([init?.signal ?? input?.signal, logicalSignal].filter(Boolean))];
    const wrapped = new response.constructor(codexBody(response.body, signals), response);
    return response.type === 'default' ? wrapped : withFetchMetadata(wrapped, response);
  };
}
