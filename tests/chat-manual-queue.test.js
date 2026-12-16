import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CHAT_MANUAL_QUEUE_STORAGE_PREFIX,
  MANUAL_QUEUE_CHANGED_EVENT,
  addManualQueueItem,
  clearManualQueue,
  moveManualQueueItem,
  readManualQueue,
  removeManualQueueItem,
} from '../app_front/features/chat/chatManualQueue.js';
import { clearChatLocalData } from '../app_front/features/chat/chatStore.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
  };
}

function withMockBrowser(fn) {
  const prevStorage = globalThis.localStorage;
  const prevWindow = globalThis.window;
  const storage = createMemoryStorage();
  const events = [];
  const win = {
    dispatchEvent(event) {
      events.push(event);
      return true;
    },
  };
  globalThis.localStorage = storage;
  globalThis.window = win;
  try {
    return fn({ storage, events });
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
}

test('addManualQueueItem stores items per chat and emits change event', () => {
  withMockBrowser(({ events }) => {
    const first = addManualQueueItem('chat-a', {
      text: 'Check the layout later',
      rawText: 'Check the layout later',
      attachmentPaths: ['/tmp/shot.png'],
    });
    assert.equal(first.length, 1);
    assert.equal(first[0].text, 'Check the layout later');
    assert.deepEqual(first[0].attachmentPaths, ['/tmp/shot.png']);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, MANUAL_QUEUE_CHANGED_EVENT);
    assert.equal(events[0].detail.chatId, 'chat-a');

    const second = addManualQueueItem('chat-a', { text: 'Second thought' });
    assert.equal(second.length, 2);
    assert.equal(readManualQueue('chat-a').length, 2);
    assert.equal(readManualQueue('chat-b').length, 0);
  });
});

test('addManualQueueItem ignores completely empty payloads', () => {
  withMockBrowser(({ events }) => {
    const items = addManualQueueItem('chat-empty', { text: '   ', rawText: '  ', attachmentPaths: [] });
    assert.deepEqual(items, []);
    assert.equal(events.length, 0);
  });
});

test('addManualQueueItem accepts pageSelectionContext without text', () => {
  withMockBrowser(() => {
    const items = addManualQueueItem('chat-pick', {
      text: '',
      rawText: '',
      pageSelectionContext: { selector: '#send-btn' },
    });
    assert.equal(items.length, 1);
    assert.deepEqual(items[0].pageSelectionContext, { selector: '#send-btn' });
  });
});

test('moveManualQueueItem reorders items and ignores out-of-bounds moves', () => {
  withMockBrowser(() => {
    addManualQueueItem('chat-order', { text: 'One' });
    addManualQueueItem('chat-order', { text: 'Two' });
    const initial = addManualQueueItem('chat-order', { text: 'Three' });
    const [a, b, c] = initial;

    // Moving first item up is a no-op.
    const same = moveManualQueueItem('chat-order', a.id, 'up');
    assert.deepEqual(same.map((i) => i.text), ['One', 'Two', 'Three']);

    // Move third item up to second.
    const movedUp = moveManualQueueItem('chat-order', c.id, 'up');
    assert.deepEqual(movedUp.map((i) => i.text), ['One', 'Three', 'Two']);

    // Move first item down to second.
    const movedDown = moveManualQueueItem('chat-order', a.id, 'down');
    assert.deepEqual(movedDown.map((i) => i.text), ['Three', 'One', 'Two']);

    // Move last item down is a no-op.
    const sameEnd = moveManualQueueItem('chat-order', b.id, 'down');
    assert.deepEqual(sameEnd.map((i) => i.text), ['Three', 'One', 'Two']);
  });
});

test('removeManualQueueItem removes one item and cleans storage when empty', () => {
  withMockBrowser(({ storage }) => {
    const [first] = addManualQueueItem('chat-rm', { text: 'Alpha' });
    const [, second] = addManualQueueItem('chat-rm', { text: 'Beta' });

    const remaining = removeManualQueueItem('chat-rm', first.id);
    assert.deepEqual(remaining.map((i) => i.text), ['Beta']);

    const empty = removeManualQueueItem('chat-rm', second.id);
    assert.deepEqual(empty, []);
    assert.equal(storage.getItem(CHAT_MANUAL_QUEUE_STORAGE_PREFIX + 'chat-rm'), null);
  });
});

test('clearManualQueue and clearChatLocalData remove stored queue items', () => {
  withMockBrowser(({ storage }) => {
    addManualQueueItem('chat-clear', { text: 'Hold me' });
    assert.ok(storage.getItem(CHAT_MANUAL_QUEUE_STORAGE_PREFIX + 'chat-clear'));
    clearManualQueue('chat-clear');
    assert.equal(storage.getItem(CHAT_MANUAL_QUEUE_STORAGE_PREFIX + 'chat-clear'), null);

    addManualQueueItem('chat-del', { text: 'Delete me' });
    assert.ok(storage.getItem(CHAT_MANUAL_QUEUE_STORAGE_PREFIX + 'chat-del'));
    clearChatLocalData('chat-del');
    assert.equal(storage.getItem(CHAT_MANUAL_QUEUE_STORAGE_PREFIX + 'chat-del'), null);
  });
});
