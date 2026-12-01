import assert from 'node:assert/strict';
import test from 'node:test';
import { CURSOR_MARKER, getKeybindings, stripTerminalSequences, TuiMainScreen, visibleWidth } from '@earendil-works/pi-tui';
import { readSecret } from '../src/secret-input.js';

function prompt(title = '请输入名称') {
  let field;
  const frames = [];
  const ctx = { mode: 'tui', ui: { custom(factory) {
    return new Promise(done => {
      field = factory({ requestRender: () => frames.push(field.render(64)) }, {}, getKeybindings(), done);
      field.focused = true;
    });
  } } };
  const result = readSecret(ctx, title);
  return { result, field, frames };
}

const start = '\x1b[200~', end = '\x1b[201~';
const fixture = 'socks5://fixture-user:fixture-pass%40word@fixture.invalid:1080';

test('bracketed paste submits the exact value for every chunk boundary', async () => {
  const paste = start + fixture + end;
  for (let split = 0; split <= paste.length; split++) {
    const { field, result, frames } = prompt();
    field.handleInput(paste.slice(0, split));
    frames.push(field.render(64));
    field.handleInput(paste.slice(split));
    field.handleInput('\r');
    assert.equal(await result, fixture);
    assert.doesNotMatch(JSON.stringify(frames), /socks5|fixture|word/);
  }
});

test('clipboard paste is literal, including control keys, until a separate submit', async () => {
  const { field, result, frames } = prompt();
  const text = 'a\r\n\x1b[31m\x7f\tb';
  for (const char of start + text + end + '\r') field.handleInput(char);
  assert.equal(await result, text);
  assert.equal(frames.length, 1);
  assert.doesNotMatch(frames[0].join(''), /31m|\x7f/);
});

test('typed text, IME and backspace update copyable output with masks only', async () => {
  const { field, result, frames } = prompt();
  field.handleInput('\x7f'); // Empty field.
  field.handleInput('\x1b[97u'); // Kitty printable a.
  field.handleInput('密');
  const beforePaste = field.render(64);
  field.handleInput(start + 'e\u0301' + end);
  field.handleInput('\x7f'); // Remove one grapheme.
  assert.deepEqual(field.render(64), beforePaste);
  assert.ok(field.render(64).at(-1).includes(CURSOR_MARKER));
  for (const frame of frames) {
    // Regular terminal selection copies visible cells. The cursor marker carries no input.
    assert.match(stripTerminalSequences(frame.at(-1)), /^\** $/);
    assert.doesNotMatch(frame.at(-1), /密|\u0301/);
  }
  for (const width of [0, 1, 2, 3, 7, 80]) {
    field.invalidate();
    for (const line of field.render(width)) assert.ok(visibleWidth(line) <= width);
  }
  field.handleInput('\r');
  assert.equal(await result, 'a密');
});

test('Pi terminal writes contain only masks while a pasted URL is on screen', async t => {
  let send;
  const writes = [];
  const terminal = {
    rows: 24, columns: 80, start(onInput) { send = onInput; }, stop() {},
    write(chunk) { writes.push(chunk); }, hideCursor() {}, showCursor() {},
  };
  const tui = new TuiMainScreen(terminal);
  const result = readSecret({ mode: 'tui', ui: { custom(factory) {
    return new Promise(done => {
      const field = factory(tui, {}, getKeybindings(), done);
      tui.addChild(field);
      tui.setFocus(field);
    });
  } } }, 'Proxy URL');
  tui.start();
  t.after(() => tui.stop());
  tui.renderNow();
  send(start + fixture + end);
  tui.renderNow();
  assert.match(writes.join(''), /Proxy URL/);
  assert.ok(writes.join('').includes('*'.repeat(fixture.length)));
  send('\r');
  assert.equal(await result, fixture);
  tui.renderNow();
  assert.doesNotMatch(writes.join(''), /socks5|fixture|%40word/);
});

test('Escape cancels, clears masks, and ignores subsequent events for that field', async () => {
  const { field, result } = prompt();
  field.handleInput(start + fixture + end);
  field.handleInput('\x1b');
  assert.equal(await result, undefined);
  field.handleInput('post-close');
  assert.equal(stripTerminalSequences(field.render(64).at(-1)), ' ');
});
