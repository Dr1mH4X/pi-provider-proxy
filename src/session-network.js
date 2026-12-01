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
    // A reference captured while enabled can still be used after unhooking.
    if (!route || isLoopbackHost(new URL(options.origin).hostname)) {
      return this.#original.dispatch(options, this.#adapt(handler));
    }
    if (route.error) return rejectDispatch(handler, route.error);
    // Our pinned 7.30 dispatcher accepts both legacy and modern handlers.
    return route.dispatcher.dispatch(options, handler);
  }
}

function restore(hooks) {
  for (const { key, descriptor, installed } of hooks) {
    if (globalThis[key] !== installed) continue;
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
  }
}

function install(state) {
  const previous = { [legacy]: globalThis[legacy], [modern]: globalThis[modern] };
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
      hooks.push({ key, descriptor, installed });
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
