import assert from 'node:assert/strict';
import test from 'node:test';
import { restoreProviderRegistrations } from '../src/provider-registration.js';

test('failed provider activation restores original providers in reverse order', () => {
  const original = { id: 'original-provider' };
  const calls = [];
  const pi = {
    registerProvider(provider) { calls.push(['restore', provider]); },
    unregisterProvider(id) { calls.push(['unregister', id]); },
  };
  restoreProviderRegistrations(pi, [
    { id: 'first', previousProvider: original },
    { id: 'second', previousProvider: undefined },
  ]);
  assert.deepEqual(calls, [['unregister', 'second'], ['restore', original]]);
});
