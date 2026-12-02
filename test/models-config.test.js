import assert from 'node:assert/strict';
import test from 'node:test';
import { parseModelsJson } from '../src/models-config.js';

test('models config accepts Pi JSONC syntax', () => {
  const parsed = parseModelsJson('\ufeff{\n  // provider comment\n  "providers": {\n    "fixture": {\n      "api": "openai-responses",\n      "baseUrl": "http://fixture.invalid/v1",\n      "models": [{ "id": "model", }],\n    },\n  },\n}');
  assert.equal(parsed.providers.fixture.models[0].id, 'model');
});

test('models config leaves comment-like string contents unchanged', () => {
  const parsed = parseModelsJson(JSON.stringify({ providers: { fixture: { baseUrl: 'https://example.invalid/a//b', api: 'openai-responses' } } }));
  assert.equal(parsed.providers.fixture.baseUrl, 'https://example.invalid/a//b');
});
