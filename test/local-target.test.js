import assert from 'node:assert/strict';
import test from 'node:test';
import { isLoopbackHost } from '../src/local-target.js';

test('loopback exemption requires a local name or a canonical local IP address', () => {
  for (const host of ['127.de', '127.cafe', '127.abc.def', '128.0.0.1', '::ffff:8000:1', 'localhost.example']) {
    assert.equal(isLoopbackHost(host), false, host);
  }
  for (const host of ['127.0.0.1', '127.200.1.2', '127.1', '0x7f000001', '2130706433', 'localhost.',
    'app.localhost', '::1', '[::1]', '::ffff:127.0.0.1', '[::ffff:7f00:1]']) {
    assert.equal(isLoopbackHost(host), true, host);
  }
});
