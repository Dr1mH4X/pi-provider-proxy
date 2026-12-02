import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { getApiProvider } from '@earendil-works/pi-ai/compat';
import { ExtensionRunner, getAgentDir } from '@earendil-works/pi-coding-agent';
import { openConfig, problem } from './config.js';
import { registerMenu } from './menu.js';
import { wrapCodexAuth } from './oauth.js';
import { createSessionNetwork } from './session-network.js';
import { createSessionHttp } from './session-http.js';
import { beforeModelListeners } from './model-events.js';
import { createModelRoutes, probeEndpoint } from './routing.js';

const nativeIds = new Set(['openai-codex', 'anthropic', 'openai', 'deepseek', 'openrouter']);
const compatibleApis = new Set(['openai-completions', 'openai-responses', 'anthropic-messages']);

// Pi composes models.json over native providers. An API override can bypass a
// native stream wrapper, so expose only IDs whose entire chat catalog uses a
// supported protocol. Reload Pi after changing the protocol of an endpoint.
function supportedCatalog(agentDir, builtins) {
  const entries = new Map(builtins.filter(p => nativeIds.has(p.id)).map(p => [p.id, { native: p }]));
  let modelsFile;
  try { modelsFile = JSON.parse(readFileSync(join(agentDir, 'models.json'), 'utf8')); }
  catch { return entries; } // Pi itself reports models.json errors.
  const builtinIds = new Set(builtins.map(p => p.id));
  for (const [id, definition] of Object.entries(modelsFile?.providers ?? {})) {
    if (!definition || typeof definition !== 'object') continue;
    const native = entries.get(id)?.native;
    const nativeApis = new Set(native?.getModels().map(model => model.api));
    const models = Array.isArray(definition.models) ? definition.models : [];
    const apis = new Set(models.map(model => model?.api ?? definition.api));
    if (native) {
      if ([...apis].some(api => api && !nativeApis.has(api))) entries.delete(id);
    } else if (!builtinIds.has(id) && apis.size === 1 && !definition.oauth) {
      const [api] = apis;
      if (compatibleApis.has(api)) entries.set(id, { api });
    }
  }
  return entries;
}

// Every Pi operation resolves provider auth before choosing a model-specific
// protocol. Blocking here also covers APIs added by a models.json overlay.
function blockedProvider(id, native, error) {
  const deny = () => { throw error; };
  return {
    id, name: native?.name ?? id,
    getModels: () => native?.getModels() ?? [],
    getAllModels: () => native?.getAllModels?.() ?? native?.getModels() ?? [],
    auth: {
      apiKey: { name: 'API key', check: async () => undefined, resolve: deny, login: deny },
      ...(native?.auth.oauth && { oauth: { ...native.auth.oauth, login: deny, refresh: deny, toAuth: deny } }),
    },
    stream: deny, streamSimple: deny,
  };
}

export default function providerProxy(pi, HostRunner = ExtensionRunner) {
  const dir = getAgentDir();
  const builtins = builtinProviders();
  const catalog = supportedCatalog(dir, builtins);
  let store, loadError;
  try { store = openConfig(join(dir, 'provider-proxy.json'), id => catalog.has(id)); }
  catch (error) { loadError = error; }
  const checked = () => {
    if (loadError) throw loadError;
    return store;
  };
  const registrations = new Map();
  const modelRoutes = createModelRoutes(
    id => checked().route(id),
    () => store?.read().followModel === true,
  );
  const blocked = new Set();
  const sessionNetwork = createSessionNetwork();
  const sessionHttp = createSessionHttp();
  let activeProvider;
  function applySessionRoute() {
    let route;
    if (activeProvider && store?.read().followModel) {
      try {
        if (blocked.has(activeProvider)) throw problem('STALE_BINDING');
        route = store.route(activeProvider);
      } catch (error) { route = error; }
    }
    sessionNetwork.set(route);
    sessionHttp.set(route);
  }
  function selectProvider(id, ctx) {
    activeProvider = id;
    checkLiveBindings(ctx);
    applySessionRoute();
  }
  function block(id, error) {
    if (blocked.has(id)) return;
    const provider = blockedProvider(id, builtins.find(p => p.id === id), error);
    pi.registerProvider(provider);
    registrations.set(id, provider);
    modelRoutes.retire(id);
    blocked.add(id);
  }
  function activate(id) {
    if (registrations.has(id)) return;
    const { native, api } = catalog.get(id);
    const route = () => checked().route(id);
    if (native) {
      const provider = {
        ...native,
        auth: id === 'openai-codex' ? wrapCodexAuth(native.auth, route) : native.auth,
        stream: modelRoutes.wrap(id, native.stream),
        streamSimple: modelRoutes.wrap(id, native.streamSimple),
      };
      pi.registerProvider(provider);
      registrations.set(id, provider);
    } else {
      // Omit the model list so Pi retains its models.json catalog and auth.
      const streamSimple = modelRoutes.wrap(id, getApiProvider(api).streamSimple);
      pi.registerProvider(id, { api, streamSimple });
      registrations.set(id, streamSimple);
    }
  }
  for (const id of loadError ? catalog.keys() : Object.keys(store.read().bindings)) {
    if (loadError || !catalog.has(id)) block(id, loadError ?? problem('STALE_BINDING'));
    else activate(id);
  }
  // /model can refresh models.json without reloading extensions. Check Pi's
  // effective chat models both on selection and before dispatching a new turn.
  function checkLiveBindings(ctx) {
    if (!registrations.size || !store) return;
    const bindings = store.read().bindings;
    const models = ctx.modelRegistry.getAll();
    for (const id of registrations.keys()) {
      if (!Object.hasOwn(bindings, id) || blocked.has(id)) continue;
      const { native, api } = catalog.get(id);
      const accepted = new Set(native ? native.getModels().map(model => model.api) : [api]);
      if (models.some(model => model.provider === id && !accepted.has(model.api))) {
        block(id, problem('STALE_BINDING'));
        catalog.delete(id);
      }
    }
  }
  const prepared = new WeakSet();
  let releaseEarlyListener;
  function prepareModel(event, ctx) {
    if (prepared.has(event)) return;
    selectProvider((event.type === 'model_select' ? event.model : ctx.model)?.provider, ctx);
    prepared.add(event);
  }
  function configureEarlyListener() {
    if (store?.read().followModel) {
      releaseEarlyListener ??= beforeModelListeners(HostRunner.prototype, commandHandler, prepareModel);
    } else {
      releaseEarlyListener?.();
      releaseEarlyListener = undefined;
    }
  }
  pi.on('model_select', prepareModel);
  pi.on('before_agent_start', (_event, ctx) => selectProvider(ctx.model?.provider, ctx));
  pi.on('session_shutdown', (_event, ctx) => {
    releaseEarlyListener?.();
    releaseEarlyListener = undefined;
    activeProvider = undefined;
    modelRoutes.dispose();
    sessionNetwork.dispose();
    sessionHttp.dispose();
    // Pi keeps its model runtime across /reload, including providers that the
    // new extension instance may no longer register.
    const { modelRegistry } = ctx;
    for (const [id, registration] of registrations) {
      const current = typeof registration === 'function'
        ? modelRegistry.getRegisteredProviderConfig(id)?.streamSimple
        : modelRegistry.getRegisteredNativeProvider(id);
      if (current === registration) pi.unregisterProvider(id);
    }
    registrations.clear();
  });
  pi.on('session_start', (event, ctx) => {
    prepareModel(event, ctx);
    if (loadError) ctx.ui.notify(loadError.message, 'error');
    else if (blocked.size) ctx.ui.notify(`${[...blocked].join(', ')} — ${problem('STALE_BINDING').message}`, 'warning');
  });
  const commandHandler = registerMenu(pi, {
    read: () => checked().read(),
    save: next => {
      // Register before publishing. Until save succeeds, each wrapper still reads the old snapshot.
      for (const id of Object.keys(next.bindings)) {
        if (blocked.has(id)) {
          if (next.bindings[id] !== checked().read().bindings[id]) throw problem('STALE_BINDING');
        } else {
          if (!catalog.has(id)) throw problem('UNKNOWN_PROVIDER');
          activate(id);
        }
      }
      checked().save(next);
      modelRoutes.refresh();
      for (const id of blocked) {
        if (Object.hasOwn(next.bindings, id)) continue;
        pi.unregisterProvider(id);
        registrations.delete(id);
        blocked.delete(id);
      }
      configureEarlyListener();
      applySessionRoute();
    },
    providers: ctx => {
      selectProvider(ctx.model?.provider, ctx);
      return [...new Set([...catalog.keys(), ...blocked])];
    },
    isBlocked: id => blocked.has(id),
    probe: (id, ctx) => {
      if (blocked.has(id)) throw problem('STALE_BINDING');
      const model = ctx.model?.provider === id ? ctx.model : ctx.modelRegistry.getAll().find(m => m.provider === id);
      return probeEndpoint(model?.baseUrl, checked().route(id));
    },
  });
  configureEarlyListener();
}
