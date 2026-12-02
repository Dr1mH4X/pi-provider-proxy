import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openConfig, routeFor, validateConfig } from '../src/config.js';

const supported = id => id === 'openai-codex';
const settings = { profiles: { '本地节点': '$TEST_PROXY' }, bindings: { 'openai-codex': '本地节点' } };

test('persists environment references and detects edits from another Pi', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-proxy-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'provider-proxy.json');
  const a = openConfig(path, supported);
  const b = openConfig(path, supported);
  a.save(settings);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), settings);
  assert.throws(() => b.save({ profiles: {}, bindings: {} }), { code: 'CONFIG_CHANGED' });
  assert.equal(routeFor(a.read(), 'openai-codex', { TEST_PROXY: 'socks5h://127.0.0.1:1080' }), 'socks5h://127.0.0.1:1080');
  assert.equal(routeFor(settings, 'other'), undefined);
  assert.throws(() => routeFor(settings, 'openai-codex', {}), { code: 'ENV_MISSING' });
  await writeFile(path, '{');
  assert.throws(() => openConfig(path, supported), { code: 'CONFIG_INVALID' });
});

test('saved URL-shaped legacy names are renamed before display and keep their routes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-proxy-legacy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'provider-proxy.json');
  const mistakenName = 'socks5://fixture:fake-password@localhost:1080';
  const config = { profiles: { 'proxy-1': '$EXISTING', [mistakenName]: 'http://localhost:8888' }, bindings: { 'openai-codex': mistakenName } };
  assert.throws(() => validateConfig(config, supported), { code: 'INVALID_NAME' });
  await writeFile(file, JSON.stringify(config));
  const store = openConfig(file, supported);
  assert.equal(store.read().bindings['openai-codex'], 'proxy-2');
  assert.equal(store.route('openai-codex'), 'http://localhost:8888/');
  store.save(store.read());
  assert.doesNotMatch(await readFile(file, 'utf8'), /fake-password/);
});

test('unavailable providers retain bindings across unrelated edits until explicitly released', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-proxy-stale-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'provider-proxy.json');
  await writeFile(file, JSON.stringify({ profiles: {}, bindings: { retired: 'direct' } }));
  const store = openConfig(file, supported);
  const original = store.read();
  store.save({ ...original, bindings: { ...original.bindings, 'openai-codex': 'direct' } });
  assert.equal(store.read().bindings.retired, 'direct');
  store.save({ profiles: {}, bindings: { 'openai-codex': 'direct' } });
  assert.throws(() => store.save(original), { code: 'UNKNOWN_PROVIDER' });
});

test('old configuration stays provider-only; followModel is a strict opt-in', () => {
  assert.deepEqual(validateConfig(settings, supported), settings);
  assert.deepEqual(validateConfig({ ...settings, followModel: false }, supported), settings);
  assert.equal(validateConfig({ ...settings, followModel: true }, supported).followModel, true);
  for (const invalid of ['false', 'true', 1, null]) {
    assert.throws(() => validateConfig({ ...settings, followModel: invalid }, supported), { code: 'CONFIG_INVALID' });
  }
});

test('removes a stale save lock and preserves an active lock conflict', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-proxy-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'provider-proxy.json');
  await writeFile(file, JSON.stringify({ profiles: {}, bindings: {} }));
  const stale = openConfig(file, supported);
  await writeFile(`${file}.lock`, '');
  const old = new Date(Date.now() - 10 * 60 * 1000);
  await utimes(`${file}.lock`, old, old);
  stale.save({ profiles: { office: 'http://office.invalid' }, bindings: {} });
  assert.deepEqual(stale.read().profiles, { office: 'http://office.invalid' });

  await writeFile(`${file}.lock`, '');
  assert.throws(() => stale.save({ profiles: {}, bindings: {} }), { code: 'CONFIG_CHANGED' });
  await rm(`${file}.lock`);
  await mkdir(`${file}.lock`);
  await writeFile(`${file}.lock/owner`, JSON.stringify({ pid: process.pid }));
  assert.throws(() => stale.save({ profiles: {}, bindings: {} }), { code: 'CONFIG_CHANGED' });
  await writeFile(`${file}.lock/owner`, JSON.stringify({ pid: 99999999 }));
  stale.save({ profiles: {}, bindings: {} });
  assert.deepEqual(stale.read().profiles, {});
});

test('credential and reference validation never echoes proxy secrets', () => {
  const bad = { profiles: { bad: 'http://me:sensitive%XX@localhost:8080' }, bindings: {} };
  assert.throws(() => validateConfig(bad, supported), e => e.code === 'INVALID_URL' && !e.message.includes('sensitive'));
  assert.throws(() => validateConfig({ profiles: {}, bindings: { 'openai-codex': 'missing' } }, supported), { code: 'UNKNOWN_PROFILE' });
  assert.throws(() => validateConfig({ profiles: {}, bindings: { nope: 'direct' } }, supported), { code: 'UNKNOWN_PROVIDER' });
});
