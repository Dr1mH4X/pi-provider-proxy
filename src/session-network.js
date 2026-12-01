import { Dispatcher } from 'undici';
import WrapHandler from 'undici/lib/handler/wrap-handler.js';
import UnwrapHandler from 'undici/lib/handler/unwrap-handler.js';
import { isLoopbackHost } from './local-target.js';
import { createRouteDispatcher } from './transport.js';

// Undici 7.30 reads .1 and sets both slots. Undici 8 reads .2 and sets
// .1 to a separate legacy adapter. Calling either setter would overwrite both.
const legacy = Symbol.for('undici.globalDispatcher.1');
const modern = Symbol.for('undici.globalDispatcher.2');

function rejectDispatch(handler, error) {
  if (typeof handler.onResponseError === 'function') handler.onResponseError(undefined, error);
  else if (typeof handler.onError === 'function') handler.onError(error);
  else throw error;
  return false;
}

function dispatchRoute(route, options, handler) {
  if (route.error) return rejectDispatch(handler, route.error);
  // Our pinned 7.30 dispatcher accepts both legacy and modern handlers.
  return route.dispatcher.dispatch(options, handler);
}

class SessionDispatcher extends Dispatcher {
  #original;
  #adapt;
  #state;

  constructor(original, adapt, state) {
    super();
    this.#original = original;
    this.#adapt = adapt;
    this.#state = state;
  }

  get webSocketOptions() { return this.#original.webSocketOptions; }
  get eventSourceOptions() { return this.#original.eventSourceOptions; }

  dispatch(options, handler) {
    const route = this.#state.route;
    if (route && !isLoopbackHost(new URL(options.origin).hostname)) return dispatchRoute(route, options, handler);
    return this.#original.dispatch(options, this.#adapt(handler));
  }
}

function restore(hooks) {
  for (const { target, key, descriptor, installed } of hooks) {
    if (Object.getOwnPropertyDescriptor(target, key)?.value !== installed) continue;
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else delete target[key];
  }
}

// Pi 1.7 replaces BOTH non-configurable data slots after session_start and on
// idle-timeout changes. Its .1 adapter calls .2.dispatch on the host agent.
// Take the prototype from the running host (Pi can have its own Undici copy).
// Shadow dispatch on that class only, and delegate every other instance.
function installPiDispatcher(state, host, adapter) {
  const target = host && Object.getPrototypeOf(host);
  const adapterType = adapter && Object.getPrototypeOf(adapter)?.constructor;
  // Pi 1.7's CLI bundle emits EnvHttpProxyAgent2 and _Dispatcher1Wrapper.
  if (!/^EnvHttpProxyAgent\d*$/.test(target?.constructor?.name) || !/^_?Dispatcher1Wrapper\d*$/.test(adapterType?.name)) return;
  // Only shadow the inherited method on a stock, extensible class prototype.
  // Respect instance/class overrides and fall back to the slot facades there.
  if (Object.hasOwn(host, 'dispatch') || Object.hasOwn(target, 'dispatch') || !Object.isExtensible(target)) return;
  const dispatch = target.dispatch;
  function installed(options, handler) {
    if (this === globalThis[modern] && state.route && !isLoopbackHost(new URL(options.origin).hostname)) {
      return dispatchRoute(state.route, options, handler);
    }
    return dispatch.call(this, options, handler);
  }
  Object.defineProperty(target, 'dispatch', { configurable: true, writable: true, value: installed });
  return { target, key: 'dispatch', installed };
}

function install(state) {
  const previous = { [legacy]: globalThis[legacy], [modern]: globalThis[modern] };
  const piHook = installPiDispatcher(state, previous[modern], previous[legacy]);
  if (piHook) return [piHook];
  const hooks = [];
  try {
    for (const key of [legacy, modern]) {
      // Node 22's bundled Undici may have initialized only the legacy slot.
      // Use the pinned ABI adapters when delegating across the slot boundary.
      const other = key === legacy ? modern : legacy;
      const originalKey = previous[key] ? key : other;
      const original = previous[originalKey];
      if (typeof original?.dispatch !== 'function') throw new Error('No default Undici dispatcher is available.');
      const adapt = originalKey === modern ? WrapHandler.wrap : UnwrapHandler.unwrap;
      const installed = new SessionDispatcher(original, adapt, state);
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
      Object.defineProperty(globalThis, key, descriptor ? { value: installed } : {
        value: installed, configurable: true, writable: true,
      });
      hooks.push({ target: globalThis, key, descriptor, installed });
    }
    return hooks;
  } catch (error) {
    restore(hooks);
    throw error;
  }
}

function resolve(route) {
  if (route instanceof Error) return { error: route };
  try {
    return { dispatcher: createRouteDispatcher(route) };
  } catch (error) {
    // Invalid configuration must replace the previous route even if its agent
    // could not be constructed. The transport validator redacts credentials.
    return { error };
  }
}

export function createSessionNetwork() {
  let state, hooks, current;
  const retiring = new Set();

  function retire(dispatcher) {
    if (!dispatcher) return;
    const closed = dispatcher.close().catch(() => dispatcher.destroy());
    retiring.add(closed);
    closed.then(() => retiring.delete(closed), () => retiring.delete(closed));
  }

  function set(route) {
    if (current === route) return;
    if (!hooks) {
      state = {};
      hooks = install(state);
    }
    const previous = state.route;
    state.route = route === undefined ? undefined : resolve(route);
    current = route;
    if (route === undefined) {
      restore(hooks);
      state = undefined;
      hooks = undefined;
    }
    retire(previous?.dispatcher);
  }

  return {
    set,
    dispose() {
      set(undefined);
      return Promise.allSettled(retiring);
    },
  };
}
