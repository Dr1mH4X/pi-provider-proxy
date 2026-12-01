import assert from 'node:assert/strict';
import test from 'node:test';
import { beforeModelListeners } from '../src/model-events.js';

test('early routing is scoped to its runner and released with the last opt-in', () => {
  const calls = [];
  class Runner {
    constructor(handler, model) { this.command = { name: 'proxy', handler }; this.model = model; }
    getCommand() { return this.command; }
    createContext() { return { model: this.model }; }
    emit(event) { calls.push([event.type, this.model]); return 'handled'; }
  }
  const first = new Runner(() => {}, 'first');
  const second = new Runner(() => {}, 'second');
  const unrelated = new Runner(() => {}, 'other');
  const original = Runner.prototype.emit;
  const prepare = (event, ctx) => calls.push(['prepare', ctx.model]);
  const stopFirst = beforeModelListeners(Runner.prototype, first.command.handler, prepare);
  const stopSecond = beforeModelListeners(Runner.prototype, second.command.handler, prepare);
  try {
    assert.equal(first.emit({ type: 'session_start' }), 'handled');
    unrelated.emit({ type: 'session_start' });
    stopFirst();
    first.emit({ type: 'model_select' });
    second.emit({ type: 'model_select' });
    second.emit({ type: 'turn_start' });
    assert.deepEqual(calls, [
      ['prepare', 'first'], ['session_start', 'first'], ['session_start', 'other'],
      ['model_select', 'first'], ['prepare', 'second'], ['model_select', 'second'], ['turn_start', 'second'],
    ]);
  } finally { stopFirst(); stopSecond(); }
  assert.equal(Runner.prototype.emit, original);
});
