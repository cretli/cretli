import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import { runChatSettingsControl } from '../lib/mcp/chat-settings-control.js';
import { CHAT_SETTINGS_MCP_TOOLS } from '../lib/mcp/builtin/chat-settings-tools.js';
import { listBuiltinMcpMutatingToolNames, listBuiltinMcpReadToolNames } from '../lib/mcp/builtin/catalog.js';
import { WORKSPACE_WATCHER_ORCHESTRATOR_PICK_PURPOSE } from '../lib/workspace-watcher-tree-owner.js';

test.after(removeIsolatedDataDir);

function makeDeps(chatRow, overrides = {}) {
  let store = { ...(overrides.initialSettings || {}) };
  return {
    getStore: () => store,
    deps: {
      findChatById: async (id) => (chatRow && chatRow.id === id ? chatRow : null),
      assertChatInWorkspace: () => {},
      loadSettingsFn: () => structuredClone(store),
      saveSettingsFn: (next) => { store = structuredClone(next); },
    },
  };
}

test('chat_settings and chat_settings_set are registered in builtin MCP catalog with expected mutating flag', () => {
  const readOnly = listBuiltinMcpReadToolNames();
  const mutating = listBuiltinMcpMutatingToolNames();
  assert.ok(readOnly.includes('chat_settings'));
  assert.ok(mutating.includes('chat_settings_set'));
  assert.equal(mutating.includes('chat_settings'), false);
  assert.equal(readOnly.includes('chat_settings_set'), false);
  assert.equal(CHAT_SETTINGS_MCP_TOOLS.length, 2);
});

test('chat_settings reads defaults and chat_settings_set patches autoTitle and chatQuickReplies safely', async () => {
  const { deps } = makeDeps({ id: 'top-chat', workspaceFolder: '/tmp/ws' });
  const ctx = { chatId: 'top-chat', workspaceFolder: '/tmp/ws', harness: 'antigravity' };

  const initial = await runChatSettingsControl(ctx, 'get', {}, deps);
  assert.equal(initial.ok, true);
  assert.equal(initial.autoTitle.source, 'server');
  assert.equal(initial.chatQuickReplies.aiSuggestions.summaryMode, 'on_title_change');
  assert.ok(initial.allowed.autoTitleSources.includes('quick_replies'));

  const updated = await runChatSettingsControl(ctx, 'patch', {
    autoTitle: { mode: 'continuous', source: 'quick_replies' },
    chatQuickReplies: { aiSuggestions: { enabled: true, summaryMode: 'every_turn' } },
  }, deps);
  assert.equal(updated.ok, true);
  assert.deepEqual(updated.changed, ['autoTitle', 'chatQuickReplies']);
  assert.equal(updated.autoTitle.mode, 'continuous');
  assert.equal(updated.autoTitle.source, 'quick_replies');
  assert.equal(updated.chatQuickReplies.aiSuggestions.enabled, true);
  assert.equal(updated.chatQuickReplies.aiSuggestions.summaryMode, 'every_turn');

  const reread = await runChatSettingsControl(ctx, 'get', {}, deps);
  assert.equal(reread.autoTitle.source, 'quick_replies');
  assert.equal(reread.chatQuickReplies.aiSuggestions.summaryMode, 'every_turn');
});

test('chat_settings_set rejects unknown sections, invalid values, and disallowed callers', async () => {
  const { deps } = makeDeps({ id: 'top-chat', workspaceFolder: '/tmp/ws' });
  const ctx = { chatId: 'top-chat', workspaceFolder: '/tmp/ws' };

  await assert.rejects(() => runChatSettingsControl(ctx, 'patch', {}, deps), /Provide at least one/);
  await assert.rejects(() => runChatSettingsControl(ctx, 'patch', { apiKeys: {} }, deps), /not writable/);
  await assert.rejects(() => runChatSettingsControl(ctx, 'patch', { autoTitle: { source: 'bogus' } }, deps), /Unknown autoTitle\.source/);
  await assert.rejects(() => runChatSettingsControl(ctx, 'patch', { autoTitle: { apiKey: 'sk-123' } }, deps), /not writable/);
  await assert.rejects(() => runChatSettingsControl(ctx, 'patch', { chatQuickReplies: { aiSuggestions: { summaryMode: 'nope' } } }, deps), /Invalid chatQuickReplies/);

  // Disallowed callers: missing chat, delegation child, widget chat, watcher cycle chat.
  for (const badChat of [
    null,
    { id: 'c1', delegationId: 'd1' },
    { id: 'c1', delegationParentChatId: 'p1' },
    { id: 'c1', widgetInstallationId: 'w1' },
    { id: 'c1', pickPurpose: WORKSPACE_WATCHER_ORCHESTRATOR_PICK_PURPOSE },
  ]) {
    const { deps: badDeps } = makeDeps(badChat);
    await assert.rejects(
      () => runChatSettingsControl({ chatId: 'c1', workspaceFolder: '/tmp/ws' }, 'patch', { autoTitle: { mode: 'off' } }, badDeps),
      /not available|needs a Cretli chat session/,
    );
  }
});

test('comparison activation snapshots HTTP providers and preserves the local model', async () => {
  const { deps } = makeDeps({ id: 'top-chat', workspaceFolder: '/tmp/ws' });
  const result = await runChatSettingsControl({ chatId: 'top-chat', workspaceFolder: '/tmp/ws' }, 'patch', {
    chatQuickReplies: { aiSuggestions: { provider: 'compare', model: 'example:4b' } },
  }, deps);
  const rows = result.chatQuickReplies.aiSuggestions.comparison;
  assert.equal(rows.find(row => row.provider === 'ollama').model, 'example:4b');
  assert.equal(new Set(rows.map(row => row.provider)).size, rows.length);
});
