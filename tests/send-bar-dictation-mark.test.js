import assert from 'node:assert/strict';
import test from 'node:test';
import { runRichViewScenario } from './helpers/rich-view-chromium.js';

test('the composer reports dictated drafts, strips invisible markers and forgets after send', { timeout: 180_000 }, async () => {
  const { result, pageErrors } = await runRichViewScenario(async ({ viewUrl }) => {
    const { createSendBar } = await import(new URL('../features/sendBar/views/sendBar.js', viewUrl));
    const MARK = '\u2063\u2063';
    const sent = [];
    const make = (id, trackDictation) => {
      const bar = createSendBar({
        getChatId: () => id,
        trackDictation,
        onSend: (text, meta) => { sent.push([text, meta.dictated]); return true; },
        showArrows: false,
        showStop: false,
      });
      document.body.append(bar.root);
      return bar;
    };
    const chips = (bar) => bar.root.querySelectorAll('.send-keys-ref-chip').length;
    const bar = make('11111111-1111-4111-8111-111111111111', true);
    const fill = (value) => { bar.input.value = value; bar.input.dispatchEvent(new Event('input', { bubbles: true })); };
    const seen = { id: bar.input.id };
    fill('typed');
    bar.submit();
    fill(`typed ${MARK}spoken`);
    seen.marked = [chips(bar), bar.input.value];
    bar.submit();
    seen.afterSend = chips(bar);
    fill(`${MARK}spoken`);
    bar.root.querySelector('.send-keys-todo-chip-clear').click();
    seen.dismissed = [chips(bar), bar.input.value];
    bar.submit();
    fill('voice mode');
    bar.markDictated();
    bar.submit();
    const terminal = make('11111111-1111-4111-8111-111111111112', false);
    terminal.markDictated();
    terminal.input.value = 'ls';
    seen.terminalId = terminal.input.id;
    terminal.submit();
    return { seen, sent };
  });
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(result.seen, {
    id: 'cretli-composer-11111111-1111-4111-8111-111111111111',
    marked: [1, 'typed spoken'],
    afterSend: 0,
    dismissed: [0, 'spoken'],
    terminalId: '',
  });
  assert.deepEqual(result.sent, [
    ['typed', false], ['typed spoken', true], ['spoken', false], ['voice mode', true], ['ls', false],
  ]);
});

test('an unsent transcript keeps its mark after a reload until it is sent', { timeout: 180_000 }, async () => {
  const { result, pageErrors } = await runRichViewScenario(async ({ viewUrl }) => {
    const { createDictationMark, clearStoredDictationMark } = await import(new URL('../features/sendBar/sendBarDictationMark.js', viewUrl));
    const map = new Map();
    const storage = { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: (k) => map.delete(k) };
    const open = (value) => {
      const input = document.createElement('input');
      input.value = value;
      const mark = createDictationMark({ host: document.createElement('div'), getInputElement: () => input, draftId: 'c1', storage });
      mark.restore();
      return { mark, input };
    };
    const out = {};
    const first = open('spoken');
    first.mark.mark();
    const second = open('spoken');
    out.restored = second.mark.isMarked();
    second.mark.suspend();
    out.suspendedKeeps = map.size;
    out.emptyDraft = [open('').mark.isMarked(), map.size];
    open('spoken').mark.mark();
    open('spoken').mark.clear();
    out.sent = [open('typed later').mark.isMarked(), map.size];
    open('spoken').mark.mark();
    clearStoredDictationMark('c1', storage);
    out.deleted = map.size;
    const caret = open('');
    caret.input.value = 'ab\u2063\u2063cd';
    caret.input.setSelectionRange(5, 5);
    caret.mark.sync();
    out.caret = [caret.input.value, caret.input.selectionStart, caret.mark.isMarked()];
    return out;
  });
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(result, {
    restored: true, suspendedKeeps: 1, emptyDraft: [false, 0], sent: [false, 0], deleted: 0, caret: ['abcd', 3, true],
  });
});
