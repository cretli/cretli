/**
 * A prompt the user typed (recorded by the harness, not POST /history) sets the chat's `lastPromptAt`;
 * delegation / watcher / resume prompts (with `origin`) and other records do not.
 */
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { addChat, getChatById, resetChatsCacheForTests, saveChats } from '../lib/persist/chats-legacy-store.js';
import { noteUserPromptRecord } from '../lib/chat-prompt-mark.js';

const settle = async (id, check) => {
  for (let i = 0; i < 50; i += 1) {
    if (check(getChatById(id))) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

test('user prompt sets lastPromptAt; prompts with origin and non-prompt records do not', async () => {
  resetChatsCacheForTests();
  saveChats([], { allowShrink: true });
  addChat('s-a', 'A', undefined, '/w', undefined, { id: 'a' });
  addChat('s-b', 'B', undefined, '/w', undefined, { id: 'b' });

  noteUserPromptRecord('b', { kind: 'localUser', text: 'go', origin: { kind: 'delegation' } }, '2026-12-04T10:00:00.000Z');
  noteUserPromptRecord('b', { kind: 'sdk', event: {} }, '2026-12-04T10:00:00.000Z');
  noteUserPromptRecord('a', { kind: 'localUser', text: 'hi' }, '2026-12-04T11:00:00.000Z');

  await settle('a', (chat) => Boolean(chat?.lastPromptAt));
  assert.equal(getChatById('a')?.lastPromptAt, '2026-12-04T11:00:00.000Z');
  assert.equal(getChatById('b')?.lastPromptAt, undefined);
});
