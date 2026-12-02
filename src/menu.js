import { isDeepStrictEqual } from 'node:util';
import { validProfileName } from './config.js';
import { readSecret, SecureInputUnavailable } from './secret-input.js';
import { validateProxyUrl } from './transport.js';
import { deviceLanguage, localizeError, messages } from './i18n.js';

const envRef = /^\$[A-Za-z_][A-Za-z0-9_]*$/;
const commonEnv = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy'];

// Pi returns the selected display string. Keep config keys separate from translated labels.
async function choose(ui, title, entries) {
  const label = await ui.select(title, entries.map(entry => entry[1]));
  return entries.find(entry => entry[1] === label)?.[0];
}

function safeAuthority(value, allowedProtocols) {
  try {
    const url = new URL(value);
    if (url.hostname && allowedProtocols.includes(url.protocol)) return `${url.protocol}//${url.host}`;
  } catch { /* Never echo malformed URLs or credentials into the terminal. */ }
}

const proxyProtocols = ['http:', 'https:', 'socks5:', 'socks5h:'];

function profileLabel(text, config, name) {
  const value = config.profiles[name];
  const address = envRef.test(value) ? value : safeAuthority(value, proxyProtocols);
  return `${text.profile} ${name}${address ? ` (${address})` : ''}`;
}

function route(text, config, provider) {
  if (!Object.hasOwn(config.bindings, provider)) return text.inherit;
  const name = config.bindings[provider];
  return name === 'direct' ? text.direct : profileLabel(text, config, name);
}

async function pickRoute(ui, text, config, provider, blocked) {
  const inherit = Symbol('inherit');
  const entries = [[inherit, text.inherit]];
  if (!blocked) entries.push(['direct', text.direct],
    ...Object.keys(config.profiles).sort().map(name => [name, profileLabel(text, config, name)]));
  const choice = await choose(ui, `${provider} — ${blocked ? text.blockedRoute : route(text, config, provider)}`, entries);
  if (choice === undefined) return;
  const bindings = { ...config.bindings, [provider]: choice };
  if (choice === inherit) delete bindings[provider];
  return { ...config, bindings };
}

async function enterProxy(ctx, text) {
  const { ui } = ctx;
  const source = await choose(ui, text.source, [['enter', text.enter], ['env', text.env]]);
  if (!source) return;
  if (source === 'env') {
    const selected = await ui.select(text.variable, [...commonEnv, text.custom]);
    if (selected === undefined) return;
    const name = selected === text.custom ? await readSecret(ctx, text.enterVariable) : selected;
    if (name === undefined) return;
    const ref = '$' + name.trim().replace(/^\$/, '');
    if (envRef.test(ref)) return ref;
    ui.notify(text.invalidVar, 'error');
    return;
  }
  const value = (await readSecret(ctx, text.proxyPrompt))?.trim();
  if (value === undefined || envRef.test(value)) return value;
  try {
    validateProxyUrl(value);
    return value;
  } catch {
    ui.notify(text.invalidUrl, 'error');
  }
}

async function manageProfiles(ctx, text, config) {
  const { ui } = ctx;
  const add = Symbol('add');
  const profile = await choose(ui, text.profiles, [
    [add, text.add], ...Object.keys(config.profiles).sort().map(name => [name, profileLabel(text, config, name)]),
  ]);
  if (profile === undefined) return;
  if (profile === add) {
    const name = (await readSecret(ctx, text.name))?.trim();
    if (name === undefined) return;
    if (!validProfileName(name)) {
      ui.notify(text.invalidName, 'error');
      return;
    }
    if (Object.hasOwn(config.profiles, name)) {
      ui.notify(text.duplicate, 'error');
      return;
    }
    const value = await enterProxy(ctx, text);
    if (value !== undefined) return { ...config, profiles: { ...config.profiles, [name]: value } };
    return;
  }

  const action = await choose(ui, profileLabel(text, config, profile), [['edit', text.edit], ['remove', text.remove]]);
  if (!action) return;
  const users = Object.keys(config.bindings).filter(id => config.bindings[id] === profile).sort().join(', ');
  const profiles = { ...config.profiles };
  if (action === 'remove') {
    if (users) {
      ui.notify(text.inUse(users), 'warning');
      return;
    }
    if (!await ui.confirm(text.remove, text.confirmRemove(profile))) return;
    delete profiles[profile];
  } else {
    const value = await enterProxy(ctx, text);
    if (value === undefined || value === profiles[profile]) return;
    if (users && !await ui.confirm(text.edit, text.affected(users))) return;
    profiles[profile] = value;
  }
  return { ...config, profiles };
}

async function testRoute(services, ctx, provider, language) {
  const text = messages(language);
  ctx.ui.notify(`${text.probing} — ${provider}`, 'info');
  try {
    const { origin: target, status, elapsedMs } = await services.probe(provider, ctx);
    const endpoint = safeAuthority(target, ['http:', 'https:']);
    if (!endpoint || !Number.isInteger(status) || !Number.isFinite(elapsedMs)) throw new Error();
    let outcome = text.reachable;
    if (status === 407) outcome = text.proxyAuth;
    else if (status === 401 || status === 403) outcome = text.auth;
    else if (status >= 400) outcome = text.httpError;
    ctx.ui.notify(`${provider} — ${endpoint} — HTTP ${status} (${Math.round(elapsedMs)} ms)\n${outcome}`, status >= 400 ? 'warning' : 'info');
  } catch (error) {
    ctx.ui.notify(localizeError(error, language, 'probeFailed'), 'error');
  }
}

export function registerMenu(pi, services, detect = deviceLanguage) {
  const language = detect();
  const text = messages(language);
  const command = {
    description: text.title,
    async handler(_args, ctx) {
      if (!ctx.hasUI) return;
      const { ui } = ctx;
      let provider = ctx.model?.provider;
      while (true) {
        let ids;
        try {
          ids = [...new Set(services.providers(ctx))];
        } catch (error) {
          ui.notify(localizeError(error, language, 'unavailable'), 'error');
          return;
        }
        if (!ids.includes(provider)) provider = ids.includes(ctx.model?.provider) ? ctx.model.provider : ids[0];
        const blocked = provider && services.isBlocked?.(provider);
        let config;
        try {
          config = structuredClone(services.read());
        } catch (error) {
          ui.notify(localizeError(error, language, 'readFailed'), 'error');
          return;
        }
        const entries = [];
        let title = `${text.title}\n${text.provider}: ${provider ?? text.none}`;
        if (provider) {
          if (provider === ctx.model?.provider) title += ` (${text.active})`;
          title += ` — ${blocked ? text.blockedRoute : route(text, config, provider)}`;
          entries.push(['bind', text.bind]);
          if (!blocked) {
            if (provider === 'openai-codex') title += `\n${config.followModel ? text.codexAuto : text.codexSse}`;
            entries.push(['test', text.test]);
          }
        }
        if (ids.length > 1) entries.push(['provider', text.chooseProvider]);
        entries.push(['profiles', text.profiles], ['scope', config.followModel ? text.sessionFollow : text.sessionOnly]);
        const action = await choose(ui, title, entries);
        if (!action) return;
        if (action === 'test') {
          await testRoute(services, ctx, provider, language);
          continue;
        }
        if (action === 'provider') {
          const selected = await choose(ui, text.chooseProvider, ids.map(id => [id, `${id} — ${services.isBlocked?.(id) ? text.blockedRoute : route(text, config, id)}`]));
          if (selected) provider = selected;
          continue;
        }
        let next;
        try {
          if (action === 'scope') {
            next = { ...config, followModel: !config.followModel };
          } else {
            next = action === 'bind' ? await pickRoute(ui, text, config, provider, blocked) : await manageProfiles(ctx, text, config);
          }
        } catch (error) {
          if (!(error instanceof SecureInputUnavailable)) throw error;
          ui.notify(text.secureInputUnavailable, 'error');
          return;
        }
        if (!next || isDeepStrictEqual(next, config)) continue;
        try {
          // A dialog can outlive another command's save. Recheck before replacing a snapshot.
          if (!isDeepStrictEqual(config, structuredClone(services.read()))) {
            ui.notify(text.stale, 'warning');
            continue;
          }
          services.save(next);
          ui.notify(text.saved, 'info');
        } catch (error) {
          ui.notify(localizeError(error, language, 'saveFailed'), 'error');
        }
      }
    },
  };
  pi.registerCommand('proxy', command);
  return command.handler;
}
