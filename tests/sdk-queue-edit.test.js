import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  composeRecalledQueueDraft,
  recallQueuedMessageToComposer,
} from '../app_front/features/chat/services/sdkQueueEdit.js';

test('composeRecalledQueueDraft returns recalled text when composer is empty', () => {
  assert.equal(composeRecalledQueueDraft('', 'Dodaj obrazek'), 'Dodaj obrazek');
  assert.equal(composeRecalledQueueDraft('   ', 'Dodaj obrazek'), 'Dodaj obrazek');
});

test('composeRecalledQueueDraft preserves an existing draft without duplicating', () => {
  assert.equal(
    composeRecalledQueueDraft('Nowy szkic', 'Wiadomosc z kolejki'),
    'Wiadomosc z kolejki\n\nNowy szkic',
  );
  assert.equal(
    composeRecalledQueueDraft('Ta sama tresc', 'Ta sama tresc'),
    'Ta sama tresc',
  );
  assert.equal(composeRecalledQueueDraft('Tylko szkic', '   '), 'Tylko szkic');
});

test('recallQueuedMessageToComposer removes from queue and fills composer via setValue', () => {
  const removed = [];
  const calls = [];
  const chat = {
    pane: {
      _sendBar: {
        input: { value: '', disabled: false, readOnly: false },
        setValue(value, opts) {
          calls.push({ value, opts });
          this.input.value = value;
          return true;
        },
      },
    },
  };

  const ok = recallQueuedMessageToComposer(chat, 'Sprawdz zamowienie', {
    removeFromQueue: (_chat, text) => {
      removed.push(text);
      return true;
    },
  });

  assert.equal(ok, true);
  assert.deepEqual(removed, ['Sprawdz zamowienie']);
  assert.deepEqual(calls, [{ value: 'Sprawdz zamowienie', opts: { focus: true } }]);
});

test('recallQueuedMessageToComposer does not edit composer when queueRemove could not be sent', () => {
  let setCalled = false;
  const chat = {
    pane: {
      _sendBar: {
        input: { value: 'Existing', disabled: false, readOnly: false },
        setValue() {
          setCalled = true;
          return true;
        },
      },
    },
  };

  const ok = recallQueuedMessageToComposer(chat, 'Queued text', {
    removeFromQueue: () => false,
  });

  assert.equal(ok, false);
  assert.equal(setCalled, false);
  assert.equal(chat.pane._sendBar.input.value, 'Existing');
});

test('recallQueuedMessageToComposer refuses read-only or disabled composer without removing from queue', () => {
  let removeCalled = false;
  const chat = {
    pane: {
      _sendBar: {
        input: { value: '', disabled: false, readOnly: true },
        setValue: () => true,
      },
    },
  };

  const ok = recallQueuedMessageToComposer(chat, 'Queued text', {
    removeFromQueue: () => {
      removeCalled = true;
      return true;
    },
  });

  assert.equal(ok, false);
  assert.equal(removeCalled, false);
});

test('recallQueuedMessageToComposer falls back to direct input update when setValue is absent', () => {
  let focused = false;
  let selection = null;
  const events = [];
  const input = {
    value: 'Druga linia',
    disabled: false,
    readOnly: false,
    dispatchEvent(event) {
      events.push(event.type);
    },
    setSelectionRange(start, end) {
      selection = [start, end];
    },
  };
  const chat = {
    pane: {
      _sendBar: {
        input,
        focusInput() {
          focused = true;
        },
      },
    },
  };

  const ok = recallQueuedMessageToComposer(chat, 'Pierwsza', {
    removeFromQueue: () => true,
  });

  assert.equal(ok, true);
  assert.equal(input.value, 'Pierwsza\n\nDruga linia');
  assert.deepEqual(events, ['input']);
  assert.equal(focused, true);
  assert.deepEqual(selection, [input.value.length, input.value.length]);
});
