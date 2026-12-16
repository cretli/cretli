import test from 'node:test';
import assert from 'node:assert/strict';
import { NEW_CHAT_DRAFT_KEY, readNewChatDraft, writeNewChatDraft } from '../app_front/features/chat/newChatDraft.js';

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    has: (key) => map.has(key),
  };
}

test('draft round-trips text, name and attachments without runtime fields', () => {
  const storage = memoryStorage();
  const entry = { key: 'a', name: 'shot.png', kind: 'image', path: '', fingerprint: 'f' };
  writeNewChatDraft({ text: 'hello\n', title: 'T', attachments: [{ ...entry, uploading: true, previewUrl: 'blob:x' }] }, storage);
  assert.deepEqual(readNewChatDraft(storage), { text: 'hello\n', title: 'T', attachments: [entry] });
});

test('an empty draft removes the stored entry', () => {
  const storage = memoryStorage();
  writeNewChatDraft({ text: 'x', title: '', attachments: [] }, storage);
  writeNewChatDraft({ text: '', title: '', attachments: [] }, storage);
  assert.equal(storage.has(NEW_CHAT_DRAFT_KEY), false);
});

test('corrupt storage reads as an empty draft', () => {
  const storage = memoryStorage();
  storage.setItem(NEW_CHAT_DRAFT_KEY, '{nope');
  assert.deepEqual(readNewChatDraft(storage), { text: '', title: '', attachments: [] });
});
