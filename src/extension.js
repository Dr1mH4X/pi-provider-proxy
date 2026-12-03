import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { ExtensionRunner, getAgentDir } from '@earendil-works/pi-coding-agent';
import { openConfig, problem } from './config.js';
import { parseModelsJson } from './models-config.js';
import { registerMenu } from './menu.js';
import { wrapCodexAuth } from './oauth.js';
import { createSessionNetwork } from './session-network.js';
import { createSessionHttp } from './session-http.js';
import { beforeModelListeners } from './model-events.js';
import { installRegistryGuard } from './registry-guard.js';
import { createModelRoutes, probeEndpoint } from './routing.js';
import { restoreProviderRegistrations } from './provider-registration.js';

const nativeIds = new Set(['openai-codex', 'anthropic', 'openai', 'google', 'deepseek', 'openrouter']);
const compatibleApis = new Set([
  'openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai',
]);

// Pi composes models.json over native providers. An API override can bypass a
// native stream wrapper, so expose only IDs whose entire chat catalog uses a
// supported protocol. Reload Pi after changing the protocol of an endpoint.
function supportedCatalog(agentDir, builtins) {
  const entries = new Map(builtins.filter(p => nativeIds.has(p.id)).map(p => [p.id, { native: p }]));
  let modelsFile;
  try { modelsFile = parseModelsJson(readFileSync(join(agentDir, 'models.json'), 'utf8')); }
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
  let currentContext;
  let releaseRegistryGuard;
  function guardRegistryRequest(model) {
    if (!model || !registrations.has(model.provider) || blocked.has(model.provider)) return;
    const entry = catalog.get(model.provider);
    if (!entry) return;
    const accepted = entry.native
      ? new Set(entry.native.getModels().map(candidate => candidate.api))
      : new Set([entry.api]);
    if (accepted.has(model.api)) return;
    const error = problem('STALE_BINDING');
    block(model.provider, error);
    throw error;
  }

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
    releaseRegistryGuard?.();
    releaseRegistryGuard = installRegistryGuard(ctx.modelRegistry, guardRegistryRequest);
    ensureRegistrations(ctx);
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
  function activate(id, ctx = currentContext) {
    const existing = ctx?.modelRegistry.getRegisteredNativeProvider(id);
    if (registrations.has(id) && registrations.get(id) === existing) return;
    const { api } = catalog.get(id);
    const base = ctx?.modelRegistry.getProvider(id) ?? builtins.find(p => p.id === id);
    if (!base) throw problem('UNKNOWN_PROVIDER');
    const route = () => checked().route(id);
    const provider = {
      ...base,
      ...(api ? { api } : {}),
      auth: id === 'openai-codex' ? wrapCodexAuth(base.auth, route) : base.auth,
      stream: modelRoutes.wrap(id, base.stream),
      streamSimple: modelRoutes.wrap(id, base.streamSimple),
    };
    pi.registerProvider(provider);
    registrations.set(id, provider);
  }
  function ensureRegistrations(ctx) {
    currentContext = ctx;
    for (const id of loadError ? catalog.keys() : Object.keys(store.read().bindings)) {
      if (loadError || !catalog.has(id)) block(id, loadError ?? problem('STALE_BINDING'));
      else activate(id, ctx);
    }
  }
  // Registrations are made after other extensions have initialized their providers.
  // Compose over the effective provider so existing auth, models and stream behavior remain intact.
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
    // Provider registration and request guards must precede every session_start
    // listener, regardless of whether ambient networking follows the model.
    releaseEarlyListener ??= beforeModelListeners(HostRunner.prototype, commandHandler, prepareModel);
  }
  pi.on('model_select', prepareModel);
  pi.on('before_agent_start', (_event, ctx) => selectProvider(ctx.model?.provider, ctx));
  pi.on('session_shutdown', (_event, ctx) => {
    releaseEarlyListener?.();
    releaseEarlyListener = undefined;
    releaseRegistryGuard?.();
    releaseRegistryGuard = undefined;
    activeProvider = undefined;
    modelRoutes.dispose();
    sessionNetwork.dispose();
    sessionHttp.dispose();
    // Pi keeps its model runtime across /reload, including providers that the
    // new extension instance may no longer register.
    const { modelRegistry } = ctx;
    for (const [id, registration] of registrations) {
      const current = modelRegistry.getRegisteredNativeProvider(id);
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
      const previous = checked().read();
      for (const id of Object.keys(next.bindings)) {
        if (blocked.has(id)) {
          if (next.bindings[id] !== previous.bindings[id]) throw problem('STALE_BINDING');
        } else if (!catalog.has(id)) {
          throw problem('UNKNOWN_PROVIDER');
        }
      }
      const activated = [];
      try {
        checked().save(next);
        for (const id of Object.keys(next.bindings)) {
          if (registrations.has(id)) continue;
          const previousProvider = currentContext?.modelRegistry.getRegisteredNativeProvider(id);
          activate(id, currentContext);
          activated.push({ id, previousProvider });
        }
      } catch (error) {
        restoreProviderRegistrations(pi, activated);
        for (const { id } of activated) registrations.delete(id);
        try { checked().save(previous); } catch { /* Preserve the original failure. */ }
        throw error;
      }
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
