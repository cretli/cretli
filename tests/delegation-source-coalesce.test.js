/**
 * "Pass to child" / "reply to parent" on a streamed answer: the chat view shows
 * several assistant history events as one block stamped with the first seq, so
 * the source resolver must coalesce them before checking the client hash.
 */
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setChatHistoryAdapterForTests } from '../lib/persist/chat-history-service.js';
import { hashDelegationContent } from '../lib/delegation-request.js';
import { resolveHistoryMessageSource } from '../lib/delegation-source.js';

/** @param {string} text @param {'snapshot' | 'delta'} [mode] */
function assistant(text, mode = 'snapshot') {
  return {
    kind: 'sdk',
    event: { type: 'assistant', streamTextMode: mode, message: { content: [{ type: 'text', text }] } },
  };
}

/** @param {Array<{ seq: number, rec: unknown }>} events */
function useHistory(events) {
  setChatHistoryAdapterForTests(/** @type {any} */ ({
    backendKind: 'test',
    loadChatHistory: async () => ({ events }),
  }));
}

const partial = 'To tylko spóźnione powiadomienie.';
const full = `${partial} Na wynik nie ma to wpływu.`;

test('snapshot answer split by a mailbox card resolves to the full text', async () => {
  useHistory([
    { seq: 352, rec: { kind: 'localUser', text: 'Child reply' } },
    { seq: 354, rec: assistant(partial) },
    { seq: 355, rec: { kind: 'mailbox', text: 'ignored' } },
    { seq: 356, rec: assistant(full) },
  ]);
  const withHash = await resolveHistoryMessageSource('chat', {
    historySeq: 354, contentHash: hashDelegationContent(full),
  });
  assert.equal(withHash.ok, true);
  assert.equal(withHash.text, full);
  assert.equal(withHash.seq, 354);

  const noHash = await resolveHistoryMessageSource('chat', { historySeq: 354 });
  assert.equal(noHash.ok, true);
  assert.equal(noHash.text, full);
});

test('a hash of the first fragment still matches the fragment', async () => {
  useHistory([
    { seq: 1, rec: assistant(partial) },
    { seq: 2, rec: assistant(full) },
  ]);
  const res = await resolveHistoryMessageSource('chat', {
    historySeq: 1, contentHash: hashDelegationContent(partial),
  });
  assert.equal(res.ok, true);
  assert.equal(res.text, partial);
});

test('delta chunks are appended', async () => {
  useHistory([
    { seq: 1, rec: assistant('Hello', 'delta') },
    { seq: 2, rec: assistant(' world', 'delta') },
  ]);
  const res = await resolveHistoryMessageSource('chat', {
    historySeq: 1, contentHash: hashDelegationContent('Hello world'),
  });
  assert.equal(res.ok, true);
  assert.equal(res.text, 'Hello world');
});

test('coalescing stops at a tool call or the next user turn', async () => {
  useHistory([
    { seq: 1, rec: assistant('First answer.') },
    { seq: 2, rec: { kind: 'sdk', event: { type: 'tool_call', name: 'Bash' } } },
    { seq: 3, rec: assistant('First answer. Second answer.') },
  ]);
  const res = await resolveHistoryMessageSource('chat', { historySeq: 1 });
  assert.equal(res.ok, true);
  assert.equal(res.text, 'First answer.');

  const changed = await resolveHistoryMessageSource('chat', {
    historySeq: 1, contentHash: hashDelegationContent('First answer. Second answer.'),
  });
  assert.equal(changed.ok, false);
  assert.equal(changed.code, 'source_changed');
});

test('a really changed message is still refused', async () => {
  useHistory([
    { seq: 7, rec: { kind: 'localUser', text: 'Original prompt' } },
  ]);
  const res = await resolveHistoryMessageSource('chat', {
    historySeq: 7, contentHash: hashDelegationContent('Edited prompt'),
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'source_changed');
});
