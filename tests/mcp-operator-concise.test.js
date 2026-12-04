/** Concise operator answers: todo_show fields/compact, handoff since_last, todo_update hints. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-operator-concise-'));
process.env.CRETLI_DATA_DIR = path.join(root, 'data');
fs.mkdirSync(process.env.CRETLI_DATA_DIR);
const { compactOperatorHandoff } = await import('../lib/mcp/mcp-external-operator-tools.js');
const { addOperatorNote, operatorHandoff } = await import('../lib/persist/operator-journal-persist.js');
const { TODO_MCP_TOOLS } = await import('../lib/mcp/builtin/todo-tools.js');

const workspaceFolder = path.join(root, 'ws');
fs.mkdirSync(workspaceFolder);
const big = 'b'.repeat(4000);
const items = [
  {
    id: 'aaaaaaaa-0000-0000-0000-000000000001', title: 'Parent todo', status: 'doing', body: big,
    updatedAt: '2026-11-05T10:00:00.000Z', blockedReason: 'waits', orchestratorChatId: 'orch-1',
    plan: { markdown: '## Plan\nstep', approvedAt: '2026-11-05T09:00:00.000Z' },
    chats: Array.from({ length: 12 }, (_, i) => ({ id: `chat-${i}-xxxxxxxx`, roles: ['impl'], deleted: false })),
    changelog: Array.from({ length: 10 }, (_, i) => ({ at: String(i), text: big.slice(0, 200) })),
  },
  ...Array.from({ length: 5 }, (_, i) => ({
    id: `bbbbbbbb-0000-0000-0000-00000000000${i}`, title: `Child ${i}`, status: 'ready', body: big,
    parentId: 'aaaaaaaa-0000-0000-0000-000000000001', siblingIndex: i, updatedAt: '2026-11-05T10:00:00.000Z',
  })),
];
const context = { client: { listTodos: async () => items, updateTodo: async () => { throw new Error('must not be called'); } }, session: { workspaceFolder } };
const tool = (name) => TODO_MCP_TOOLS.find((t) => t.name === name);

test('todo_show fields returns only the requested keys and no body', async () => {
  for (const fields of [['status', 'updated_at', 'blocked_reason', 'children_count'], 'status,updated_at,blocked_reason,children_count']) {
    const out = await tool('todo_show').handler({ todo_id: 'aaaaaaaa', fields }, context);
    assert.deepEqual(Object.keys(out.structuredContent.item).sort(), ['blocked_reason', 'children_count', 'id', 'status', 'updated_at']);
    assert.equal(out.structuredContent.item.children_count, 5);
    assert.equal(out.structuredContent.item.blocked_reason, 'waits');
    assert.ok(!out.content[0].text.includes(big.slice(0, 50)), 'body text is not returned');
    assert.ok(JSON.stringify(out).length < 1500, `fields answer is tiny (${JSON.stringify(out).length})`);
  }
  const withBody = await tool('todo_show').handler({ todo_id: 'aaaaaaaa', fields: ['body', 'plan_gate', 'review_state'] }, context);
  assert.ok(String(withBody.structuredContent.item.body).startsWith('bbb'), 'body only when listed');
  assert.equal(withBody.structuredContent.item.plan_gate, 'open');
  assert.equal(typeof withBody.structuredContent.item.review_state, 'string');
});

test('todo_show compact is shorter than the default and collapses chats/children', async () => {
  const full = await tool('todo_show').handler({ todo_id: 'aaaaaaaa' }, context);
  const compact = await tool('todo_show').handler({ todo_id: 'aaaaaaaa', compact: true }, context);
  const item = compact.structuredContent.item;
  assert.ok(JSON.stringify(compact).length < JSON.stringify(full).length / 3, 'compact is much shorter');
  assert.ok(compact.content[0].text.length < full.content[0].text.length);
  assert.deepEqual(item.chats, { count: 12, orchestrator_chat_id: 'orch-1' });
  assert.equal(item.body, undefined);
  assert.equal(item.body_chars, big.length);
  assert.equal(item.children.length, 5);
  assert.deepEqual(Object.keys(item.children[0]).sort(), ['id', 'status', 'title']);
  assert.match(item.review_line, /^review: code=/);
  assert.equal(item.review, undefined, 'no per-subject review block');
  assert.equal(item.changelog, undefined);
  // Default output is unchanged: body page, chats, review block.
  assert.ok(String(full.structuredContent.item.body).startsWith('bbb'));
  assert.equal(full.structuredContent.item.chats.length, 12);
  assert.ok(full.structuredContent.item.review);
});

test('handoff since_last lists only notes written after the previous handoff', () => {
  let now = Date.parse('2026-11-05T10:00:00.000Z');
  const options = { dataDir: process.env.CRETLI_DATA_DIR, get now() { return now; } };
  const scope = { workspaceFolder, clientId: 'c', clientName: 'C', sessionId: 's1' };
  addOperatorNote(scope, { kind: 'decision', text: 'old one' }, options);
  addOperatorNote(scope, { kind: 'temporary_setting', text: 'expired', expiresAt: '2026-11-05T10:30:00.000Z' }, options);
  const call = () => { now += 60_000; return compactOperatorHandoff(operatorHandoff(scope, {}, options), { since_last: true }, now); };

  const first = call();
  assert.equal(first.since, null);
  assert.deepEqual(first.notes.map((n) => n.text), ['expired', 'old one'], 'first handoff lists every live note');

  now += 60 * 60_000; // the temporary setting expires
  const second = call();
  assert.equal(second.notes.length, 0, 'nothing changed since the previous handoff');
  assert.equal(second.notes_unchanged_count, 1);
  assert.equal(second.notes_expired_count, 1);
  assert.equal(second.since_last, true);

  now += 60_000;
  addOperatorNote(scope, { kind: 'question', text: 'new one' }, options);
  const third = call();
  assert.deepEqual(third.notes.map((n) => n.text), ['new one']);
  assert.equal(third.notes_unchanged_count, 1);
  assert.equal(third.notes_expired_count, 1);

  const plain = compactOperatorHandoff(operatorHandoff(scope, {}, options), {}, now);
  assert.equal(plain.notes_unchanged_count, undefined, 'default handoff unchanged');
  assert.deepEqual(plain.notes.map((n) => n.text), ['new one', 'old one'], 'expired notes are never listed');
});

async function updateError(args) {
  await assert.rejects(tool('todo_update').handler({ todo_id: 'aaaaaaaa', expected_updated_at: 'x', ...args }, context), (err) => {
    assert.equal(err.code, 'VALIDATION_ERROR');
    assert.equal(typeof err.details.hint, 'string');
    updateError.last = err;
    return true;
  });
  return updateError.last;
}

test('todo_update validation errors teach the fix', async () => {
  const missing = await updateError({ status: 'ready', body: 'x' });
  assert.match(missing.message, /status, body/);
  assert.match(missing.details.hint, /patch: \{ status: "ready" \}/);
  assert.deepEqual(missing.details.misplaced_keys, ['status', 'body']);

  const note = await updateError({ patch: { note: 'remember this' } });
  assert.match(note.message, /Unsupported patch fields: note/);
  assert.match(note.details.hint, /body_append/);
  const comment = await updateError({ patch: { comment: 'x' } });
  assert.match(comment.details.hint, /body_append/);

  const plan = await updateError({ patch: { plan: '## Plan' } });
  assert.match(plan.message, /not a string/);
  assert.match(plan.details.hint, /plan: \{ markdown: /);
});
