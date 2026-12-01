import UnwrapHandler from 'undici/lib/handler/unwrap-handler.js';
import { errors } from 'undici';

const originalConnectError = Symbol('original connection error');
const forwardedCallbacks = ['onBodySent', 'onRequestSent', 'onResponseStarted', 'onHeaders', 'onData'];

export function terminalConnectError(error) {
  // Undici reconnects for these codes instead of failing the pending request.
  if (error?.code !== 'UND_ERR_SOCKET' && error?.code !== 'UND_ERR_INFO') return error;
  return Object.assign(new Error(error.message), { [originalConnectError]: error });
}

export function createConnectionDemand() {
  const origins = new Map();

  function attach(dispatcher) {
    const dispatch = dispatcher.dispatch.bind(dispatcher);
    dispatcher.dispatch = (options, incoming) => {
      const handler = UnwrapHandler.unwrap(incoming);
      if (typeof handler.onConnect !== 'function' || typeof handler.onError !== 'function') {
        return dispatch(options, incoming);
      }
      const origin = new URL(options.origin).origin;
      origins.set(origin, (origins.get(origin) ?? 0) + 1);
      let pending = true;
      let cancelled;
      let abortRequest;
      function release() {
        if (!pending) return;
        pending = false;
        const remaining = origins.get(origin) - 1;
        if (remaining) origins.set(origin, remaining);
        else origins.delete(origin);
      }
      const wrapped = {
        onConnect(abort) {
          release();
          abortRequest = abort;
          // Fail this unwritten request without closing a socket another request can use.
          if (cancelled) throw cancelled;
        },
        onError(error) {
          release();
          return handler.onError(cancelled ?? error?.[originalConnectError] ?? error);
        },
      };
      for (const name of forwardedCallbacks) {
        if (typeof handler[name] === 'function') wrapped[name] = handler[name].bind(handler);
      }
      for (const name of ['onComplete', 'onUpgrade']) {
        if (typeof handler[name] === 'function') {
          wrapped[name] = (...args) => {
            release();
            return handler[name](...args);
          };
        }
      }
      try {
        // Fetch only provides cancellation through this callback, so register it before socket setup.
        handler.onConnect(reason => {
          release();
          cancelled ??= reason ?? new errors.RequestAbortedError();
          abortRequest?.(cancelled);
        });
      } catch (error) {
        release();
        handler.onError(error);
        return false;
      }
      if (cancelled) {
        handler.onError(cancelled);
        return false;
      }
      try { return dispatch(options, wrapped); }
      catch (error) { release(); throw error; }
    };
    return dispatcher;
  }

  return { attach, waiting: origin => origins.has(origin) };
}
