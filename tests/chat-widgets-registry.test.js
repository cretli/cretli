import assert from 'node:assert/strict';
import { listChatWidgetTypes, validateChatWidget } from '../lib/chat-widgets/registry.js';

assert.deepEqual(listChatWidgetTypes(), ['todo', 'app', 'decision', 'browser_handoff', 'desktop', 'android', 'usage', 'settings', 'chat', 'archive', 'harness_unlock', 'mcp-app', 'consent', 'external_action', 'secret_request']);
assert.equal(validateChatWidget('chat', { chat_id: 'chat-123' }).ok, true);
for (const props of [{}, { chat_id: ' ' }, { chat_id: 'https://example.com' }, { chat_id: 'chat-123', title: 'Forged' }]) {
  assert.equal(validateChatWidget('chat', props).ok, false);
}
assert.equal(validateChatWidget('not-registered', {}).code, 'unknown_widget_type');
assert.equal(validateChatWidget('todo', { todo_ids: ['x'] }).ok, true);
for (const mode of ['card', 'list', 'tree']) assert.equal(validateChatWidget('todo', { todo_ids: ['x'], mode }).ok, true);
// The former `tile` name is not an alias: card is the only single-todo mode.
assert.equal(validateChatWidget('todo', { todo_ids: ['x'], mode: 'tile' }).code, 'invalid_widget_props');
// todo_ids holds 1..20 references.
assert.equal(validateChatWidget('todo', { todo_ids: [] }).code, 'invalid_widget_props');
assert.equal(validateChatWidget('todo', { todo_ids: Array.from({ length: 20 }, (_, i) => `t-${i}`) }).ok, true);
assert.equal(validateChatWidget('todo', { todo_ids: Array.from({ length: 21 }, (_, i) => `t-${i}`) }).code, 'invalid_widget_props');
assert.equal(validateChatWidget('todo', { todo_ids: ['x', ' '] }).code, 'invalid_widget_props');
// mode is a string option only: an object (data snapshot) or unknown value is rejected.
assert.equal(validateChatWidget('todo', { todo_ids: [], mode: { snapshot: { title: 'x' } } }).code, 'invalid_widget_props');
assert.equal(validateChatWidget('todo', { todo_ids: [], mode: 'grid' }).code, 'invalid_widget_props');
assert.equal(validateChatWidget('todo', { todo_ids: [], mode: ['card'] }).code, 'invalid_widget_props');
assert.equal(validateChatWidget('todo', { todo_ids: ['x'], snapshot: { body: 'not allowed' } }).code, 'invalid_widget_props');
assert.equal(validateChatWidget('app', { app_id: 'terminal', data: 'x'.repeat(5000) }).code, 'widget_props_too_large');
assert.equal(validateChatWidget('decision', { title: 'inline snapshot' }).code, 'invalid_widget_props');

assert.equal(validateChatWidget('android', { serial: 'emulator-5554' }).ok, true);
for (const props of [{ serial: 'x;id' }, { serial: 'x', workspaceFolder: '/foreign' }, { serial: '' }, { serial: 'x', control: true }]) assert.equal(validateChatWidget('android', props).ok, false);

assert.equal(validateChatWidget('browser_handoff', { browserSessionId: 'session', browserTabId: 'tab' }).ok, true);
assert.equal(validateChatWidget('browser_handoff', { tabId: 7 }).ok, true);
for (const props of [{}, { tabId: 0 }, { tabId: 1, url: 'https://example.com' }, { tabId: 1, browserTabId: 'tab' }]) {
  assert.equal(validateChatWidget('browser_handoff', props).ok, false);
}
