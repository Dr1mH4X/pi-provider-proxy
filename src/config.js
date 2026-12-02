import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { validateProxyUrl } from './transport.js';
import { localizeError } from './i18n.js';

export function problem(code) {
  return Object.assign(new Error(localizeError({ code })), { code });
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const envReference = /^\$([A-Za-z_][A-Za-z0-9_]*)$/;
const staleLockMs = 5 * 60 * 1000;
function proxyUrl(value) {
  try { return validateProxyUrl(value); } catch { throw problem('INVALID_URL'); }
}

const urlInName = /[a-z][a-z\d+.-]*:\/\//i;

export function validProfileName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 80 && name.trim() === name &&
    !/[\p{Cc}\p{Cf}]/u.test(name) && !urlInName.test(name) &&
    !Object.hasOwn(Object.prototype, name) && name !== 'direct' && name !== 'prototype';
}

export function validateConfig(config, isSupported = () => true) {
  if (!isRecord(config) || !isRecord(config.profiles) || !isRecord(config.bindings) ||
      (Object.hasOwn(config, 'followModel') && typeof config.followModel !== 'boolean')) throw problem('CONFIG_INVALID');
  for (const [name, source] of Object.entries(config.profiles)) {
    if (!validProfileName(name)) throw problem('INVALID_NAME');
    if (typeof source !== 'string') throw problem('INVALID_URL');
    if (!envReference.test(source)) proxyUrl(source);
  }
  for (const [id, name] of Object.entries(config.bindings)) {
    if (!isSupported(id)) throw problem('UNKNOWN_PROVIDER');
    if (typeof name !== 'string' || (name !== 'direct' && !Object.hasOwn(config.profiles, name))) throw problem('UNKNOWN_PROFILE');
  }
  return { profiles: { ...config.profiles }, bindings: { ...config.bindings }, ...(config.followModel && { followModel: true }) };
}

export function routeFor(config, provider, env = process.env) {
  if (!Object.hasOwn(config.bindings, provider)) return undefined;
  const name = config.bindings[provider];
  if (name === 'direct') return name;
  const source = config.profiles[name];
  const match = envReference.exec(source);
  if (!match) return proxyUrl(source);
  const resolved = env[match[1]];
  if (!resolved) throw problem('ENV_MISSING');
  return proxyUrl(resolved);
}

// Older releases accepted URLs as display names. Rename only those keys in
// the private read snapshot and preserve all routes. The next save persists it.
function migrateLegacyNames(config) {
  if (!isRecord(config?.profiles) || !isRecord(config.bindings)) return config;
  const renames = new Map();
  let sequence = 0;
  for (const name of Object.keys(config.profiles)) {
    if (!urlInName.test(name)) continue;
    let safeName;
    do { safeName = `proxy-${++sequence}`; } while (Object.hasOwn(config.profiles, safeName));
    renames.set(name, safeName);
    config.profiles[safeName] = config.profiles[name];
    delete config.profiles[name];
  }
  for (const [id, name] of Object.entries(config.bindings)) {
    if (renames.has(name)) config.bindings[id] = renames.get(name);
  }
  return config;
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

function acquireLock(file) {
  const lock = `${file}.lock`;
  const owner = join(lock, 'owner');
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      writeFileSync(owner, JSON.stringify({ pid: process.pid, token: randomUUID() }), { mode: 0o600, flag: 'wx' });
      return { lock, owner };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const stat = statSync(lock);
        if (!stat.isDirectory()) {
          // Recover the pre-directory lock format only after it is old enough.
          if (Date.now() - stat.mtimeMs <= staleLockMs) throw error;
          rmSync(lock, { force: true });
          continue;
        }
        let stale = false;
        try {
          const data = JSON.parse(readFileSync(owner, 'utf8'));
          stale = !processAlive(data.pid);
        } catch {
          stale = Date.now() - stat.mtimeMs > staleLockMs;
        }
        if (!stale) throw error;
        // rmdir only succeeds if no other writer has acquired the directory
        // and created its owner file in the meantime.
        rmSync(owner, { force: true });
        rmdirSync(lock);
      } catch (staleError) {
        if (staleError.code === 'EEXIST') throw staleError;
        throw error;
      }
    }
  }
  throw new Error('Could not acquire proxy settings lock.');
}

function releaseLock(lease) {
  rmSync(lease.owner, { force: true });
  try { rmdirSync(lease.lock); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function readText(file) {
  try { return readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw problem('CONFIG_IO'); }
}

// A session uses one snapshot. On a conflicting external edit, require /reload
// instead of replacing the other session's choices or adopting half an update.
export function openConfig(file, isSupported) {
  const parse = text => {
    if (text === null) return { profiles: {}, bindings: {} };
    let parsed;
    try { parsed = JSON.parse(text); } catch { throw problem('CONFIG_INVALID'); }
    // Keep persisted bindings even if a provider's protocol has changed. The
    // extension installs a request guard for those IDs until the user unbinds.
    return validateConfig(migrateLegacyNames(parsed));
  };
  let disk = readText(file);
  let current = parse(disk);
  return {
    read: () => structuredClone(current),
    route: id => routeFor(current, id),
    save(next) {
      const config = validateConfig(next, id => isSupported(id) ||
        (Object.hasOwn(current.bindings, id) && next.bindings[id] === current.bindings[id]));
      const text = JSON.stringify(config, null, 2) + '\n';
      const tmp = `${file}.${randomUUID()}.tmp`;
      let lease;
      try {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        lease = acquireLock(file);
        if (readText(file) !== disk) throw problem('CONFIG_CHANGED');
        writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
        renameSync(tmp, file);
        disk = text;
        current = config;
      } catch (error) {
        if (error.code === 'CONFIG_CHANGED' || error.code === 'EEXIST') throw problem('CONFIG_CHANGED');
        throw problem('CONFIG_IO');
      } finally {
        if (lease) releaseLock(lease);
        rmSync(tmp, { force: true });
      }
    },
  };
}
