import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  createTodoWidgetActionContextStore,
  queueTodoWidgetActionContext,
  takeTodoWidgetActionContext,
} from '../lib/chat-widgets/todo-action-context.js';
import { appendTodoWidgetActionHistoryRecord } from '../lib/chat-widgets/history.js';
import { buildSdkDispatchPrompt, decorateHarnessPrompt } from '../lib/sdk/harness-plan-prompt.ts';
import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import { beginUpdateOperation, endUpdateOperation } from '../lib/update-gate.js';
import { bindSdkPromptRunner } from '../lib/sdk/cursor-agent-sdk-ws.ts';

const STORE_FILE = path.join(ISOLATED_DATA_DIR, 'todo-widget-action-context.json');
const NOTE = /^\[widget-action\] .*$/gm;
const notesIn = (prompt) => prompt.match(NOTE) || [];
let seq = 0;

const record = (chatId, action) => appendTodoWidgetActionHistoryRecord(chatId, action, {
  append: async () => ({ ok: true, appended: [{ seq: ++seq, rec: {} }] }),
  broadcast: () => {},
});
const makeRoom = (chatId, runId) => ({ chatId, cwd: ISOLATED_DATA_DIR, sdkMode: 'agent', currentRun: { id: runId } });
const dispatch = {
  harness: (room, text) => decorateHarnessPrompt(room, text, 'codex'),
  sdk: async (room, text) => buildSdkDispatchPrompt(room, text, { cwd: room.cwd, chatId: room.chatId, mode: 'agent' }),
};

for (const [name, send] of Object.entries(dispatch)) {
  test(`${name} dispatch delivers a note once, not on the next turn or a retry run`, async () => {
    const chatId = `${name}-once`;
    await record(chatId, { todoId: 'todo-12345678', action: 'track', track: 'quick', secret: 'do-not-copy', plan: 'private plan' });
    const room = makeRoom(chatId, 'run-1');
    const first = await send(room, 'user text');
    assert.deepEqual(notesIn(first), ['[widget-action] User changed tracking on todo todo-123 (quick)']);
    assert.ok(first.endsWith('user text'));
    assert.doesNotMatch(first, /do-not-copy|private plan/);
    // A rebuilt prompt inside the same run (fresh-session retry) keeps the block.
    assert.deepEqual(notesIn(await send(room, 'user text')), notesIn(first));
    room.currentRun = { id: 'run-2' };
    assert.deepEqual(notesIn(await send(room, 'user text')), []);
    assert.deepEqual(notesIn(await send(makeRoom(chatId, 'run-3'), 'after resume')), []);
  });

  test(`${name} dispatch leaves notes pending for a slash command`, async () => {
    const chatId = `${name}-slash`;
    await record(chatId, { todoId: 'todo-12345678', action: 'run' });
    const room = makeRoom(chatId, 'run-1');
    assert.deepEqual(notesIn(await send(room, '/compact')), []);
    room.currentRun = { id: 'run-2' };
    assert.equal(notesIn(await send(room, 'next')).length, 1);
  });

  test(`${name} dispatch carries at most five lines`, async () => {
    const chatId = `${name}-max`;
    for (let i = 1; i <= 6; i += 1) await record(chatId, { todoId: `todo-${i}`, action: 'run' });
    const notes = notesIn(await send(makeRoom(chatId, 'run-1'), 'go'));
    assert.equal(notes.length, 5);
    assert.doesNotMatch(notes[0], /todo-1$/);
    assert.match(notes[4], /todo-6$/);
  });
}

test('the history record stays the only stored trace: no note text in the chat history payload', async () => {
  const appendedRecords = [];
  await appendTodoWidgetActionHistoryRecord('chat-display', { todoId: 'todo-12345678', action: 'approve' }, {
    append: async (_chatId, records) => {
      appendedRecords.push(...records);
      return { ok: true, appended: [{ seq: 1, rec: records[0] }] };
    },
    broadcast: () => {},
  });
  const room = makeRoom('chat-display', 'run-1');
  assert.equal(notesIn(await dispatch.harness(room, 'visible')).length, 1);
  assert.doesNotMatch(JSON.stringify(appendedRecords), /\[widget-action\]/);
});

test('a turn with nothing pending does not write the store file', async () => {
  fs.rmSync(STORE_FILE, { force: true });
  await dispatch.harness(makeRoom('chat-idle', 'run-1'), 'hello');
  assert.equal(fs.existsSync(STORE_FILE), false);
});

test('pending notes survive a restart and a consumed note does not come back', () => {
  const file = path.join(ISOLATED_DATA_DIR, 'restart.json');
  queueTodoWidgetActionContext('chat-1', { todoId: 'todo-1', action: 'run' }, [{ seq: 1 }], { store: createTodoWidgetActionContextStore({ file }) });
  assert.match(takeTodoWidgetActionContext('chat-1', { store: createTodoWidgetActionContextStore({ file }) }), /todo-1/);
  assert.equal(takeTodoWidgetActionContext('chat-1', { store: createTodoWidgetActionContextStore({ file }) }), '');
});

test('invalid actions and failed appends queue nothing', async () => {
  assert.equal(queueTodoWidgetActionContext('chat-bad', { todoId: 'bad value', action: 'run' }, [{ seq: 1 }]), false);
  assert.equal(queueTodoWidgetActionContext('chat-bad', { todoId: 'todo-1', action: 'run' }, []), false);
  await appendTodoWidgetActionHistoryRecord('chat-bad', { todoId: 'todo-1', action: 'approve' }, {
    append: async () => ({ ok: false, code: 'write_failed' }),
    broadcast: () => {},
  });
  assert.equal(takeTodoWidgetActionContext('chat-bad'), '');
});

test('every harness runner builds its model prompt at a covered dispatch point', () => {
  const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
  const runners = fs.readdirSync(new URL('../harnesses/', import.meta.url), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `harnesses/${entry.name}/${entry.name}-agent-ws.js`);
  for (const rel of [...runners, 'lib/claude/claude-agent-ws.ts', 'lib/codex/codex-agent-ws.ts']) {
    assert.match(read(rel), /decorateHarnessPrompt\(room, /, rel);
  }
  assert.match(read('lib/sdk/cursor-agent-sdk-ws.ts'), /buildSdkDispatchPrompt\(room, promptText, /);
});

test('a run refused by the update gate keeps the note for the next real send', async () => {
  await record('chat-refused', { todoId: 'todo-12345678', action: 'run' });
  const room = { clients: new Set(), pendingPrompts: [], eventLog: [], eventSeq: 0, chatId: 'chat-refused', sessionKey: 'chat-refused', eventStreamId: 'refused', sdkMode: 'agent', busy: false };
  bindSdkPromptRunner(room, {}, {});
  const operation = beginUpdateOperation({ reason: 'test' });
  assert.equal(operation.allowed, true, JSON.stringify(operation));
  try {
    await room.startPrompt('go', 'agent');
  } finally {
    endUpdateOperation(operation.operationId);
  }
  assert.equal(room.eventLog.at(-1).payload.code, 'update_in_progress');
  assert.match(takeTodoWidgetActionContext('chat-refused'), /todo-123/);
});
