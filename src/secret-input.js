import { CURSOR_MARKER, decodeKittyPrintable, renderFakeCursor, StdinBuffer, truncateToWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

// Only this closure owns the field value. Rendering and terminal selection see masks from the first frame.
function maskedField(title, tui, keys, done) {
  let value = '';
  let closed = false;
  const input = new StdinBuffer();

  function dispose() {
    closed = true;
    value = '';
    input.destroy();
    input.removeAllListeners();
  }

  function finish(result) {
    dispose();
    done(result);
  }

  input.on('paste', text => {
    // Keep paste literal (including Enter/Escape) until the menu validates the submitted field.
    value += text;
    tui.requestRender();
  });
  input.on('data', data => {
    if (keys.matches(data, 'tui.select.cancel')) return finish(undefined);
    if (keys.matches(data, 'tui.input.submit') || data === '\n') return finish(value);
    if (keys.matches(data, 'tui.editor.deleteCharBackward')) {
      const last = graphemes.segment(value).containing(value.length - 1);
      if (last) value = value.slice(0, last.index);
    } else {
      const text = decodeKittyPrintable(data) ?? data;
      if (!text || /\p{Cc}/u.test(text)) return;
      value += text;
    }
    tui.requestRender();
  });

  return {
    focused: false,
    handleInput(data) { if (!closed) input.process(data); },
    render(width) {
      if (width < 1) return [];
      const mask = '*'.repeat(Math.min(value.length, width - 1));
      const cursor = (this.focused ? CURSOR_MARKER : '') + renderFakeCursor(' ');
      return [...wrapTextWithAnsi(title, width).map(line => truncateToWidth(line, width, '')), mask + cursor];
    },
    invalidate() {},
    dispose,
  };
}

export class SecureInputUnavailable extends Error {}

export async function readSecret(ctx, title) {
  // RPC supports ordinary input but has no masked-input protocol or custom component host.
  if (ctx.mode !== 'tui' || typeof ctx.ui.custom !== 'function') throw new SecureInputUnavailable();
  let field;
  try {
    const result = await ctx.ui.custom((tui, _theme, keys, done) => {
      field = maskedField(title, tui, keys, done);
      return field;
    }, { blocked: { kind: 'question', message: title } });
    if (field) return result;
  } catch { /* Never report a UI exception that may contain input. */ }
  finally { field?.dispose(); }
  throw new SecureInputUnavailable();
}
