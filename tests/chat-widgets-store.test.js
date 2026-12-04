import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-widget-store-'));
try {
  const store = createChatWidgetStore({ dataDir: dir });
  const created = store.create({ chatId: 'chat-1', type: 'todo', props: { todo_ids: ['todo-a'] } });
  assert.equal(store.get(created.id, 'chat-1').type, 'todo');
  assert.equal(store.get(created.id, 'chat-2'), null);
  assert.deepEqual(store.list('chat-1').map((row) => row.id), [created.id]);
  assert.equal(createChatWidgetStore({ dataDir: dir }).get(created.id, 'chat-1').id, created.id);
  assert.equal(store.updateState(created.id, 'done').state, 'done');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
