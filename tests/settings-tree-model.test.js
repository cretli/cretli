import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SETTINGS_CATEGORIES,
  SETTINGS_GROUPS,
  SETTINGS_SUBCATEGORIES,
} from '../app_front/features/settings/settingsCategories.js';
import {
  buildSettingsTree,
  filterSettingsTree,
  filterSettingsScope,
  findSettingsTreeNode,
  foldHarnessProviders,
  groupSettingsTree,
  harnessIdForSettingsTab,
  layoutBAiSettingsTree,
  maxSettingsSubtreeDepth,
  resolveSettingsTreeActive,
  settingsSidebarTransition,
  settingsTreeExpansion,
} from '../app_front/features/settings/settingsTreeModel.js';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';

const tree = buildSettingsTree(SETTINGS_CATEGORIES, SETTINGS_SUBCATEGORIES);

test('manifest tree has unique ids, valid parents, and PL/EN labels for every node', () => {
  assert.equal(tree.length, SETTINGS_CATEGORIES.length);
  const ids = new Set([...SETTINGS_CATEGORIES, ...SETTINGS_SUBCATEGORIES].map((node) => node.id));
  assert.equal(ids.size, SETTINGS_CATEGORIES.length + SETTINGS_SUBCATEGORIES.length);
  for (const node of SETTINGS_SUBCATEGORIES) {
    assert.ok(ids.has(node.parent), node.parent);
    for (const dict of [en, pl]) {
      assert.ok(node.labelKey.split('.').reduce((value, key) => value?.[key], dict), node.labelKey);
    }
  }
});

test('groupSettingsTree renders exactly 8 logical groups and never redirects advanced nodes', () => {
  const grouped = groupSettingsTree(tree, SETTINGS_GROUPS);
  assert.deepEqual(grouped.map((g) => g.group), ['app', 'ai', 'workspace', 'development', 'agents', 'automation', 'usage', 'server']);
  assert.equal(grouped.some((g) => g.group === 'advanced'), false);
  const byGroup = Object.fromEntries(grouped.map((g) => [g.group, g.nodes.map((n) => n.id)]));
  // Advanced metadata stays on nodes without pulling them out of their logical group.
  assert.ok(byGroup.workspace.includes('execution'));
  assert.ok(byGroup.automation.includes('watcher'));
  assert.ok(byGroup.automation.includes('jobs'));
  assert.deepEqual(byGroup.usage, [
    'usage',
    'usage-api-keys',
    'usage-analytics',
    'usage-billing',
    'usage-limits',
    'usage-delegations',
    'usage-settings',
  ]);
  assert.deepEqual(byGroup.server, ['connection', 'integrations', 'maintenance', 'diagnostics']);
});

test('MCP branch does not exceed 2 nesting levels and keeps Operator tabs routable', () => {
  const mcpNode = findSettingsTreeNode(tree, 'mcp');
  assert.ok(mcpNode, 'mcp branch exists');
  assert.equal(maxSettingsSubtreeDepth(mcpNode), 2);
  assert.deepEqual(mcpNode.children.map((c) => c.id), ['mcp-general', 'mcp-clients', 'mcp-operator']);
  const operatorNode = findSettingsTreeNode(tree, 'mcp-operator');
  assert.equal(operatorNode.children.length, 0);
  // Legacy deep links to inner MCP Operator tabs highlight the flattened Operator leaf.
  for (const tab of ['mcp-operator', 'mcp-operator-playbook', 'mcp-operator-proposals', 'mcp-operator-activity', 'mcp-operator-grants']) {
    assert.deepEqual(resolveSettingsTreeActive(tree, tab), {
      id: 'mcp-operator',
      ancestors: ['integrations', 'mcp'],
    }, tab);
  }
});

test('ops and diagnostic panels are wired into the tree with dev-only gating for Status parser', () => {
  const integrations = findSettingsTreeNode(tree, 'integrations');
  const diagnostics = findSettingsTreeNode(tree, 'diagnostics');
  assert.ok(integrations.children.some((n) => n.id === 'integrations-ssh'));
  assert.ok(integrations.children.some((n) => n.id === 'integrations-fleet'));
  assert.deepEqual(findSettingsTreeNode(tree, 'devices').children.map(n => n.id), ['connection-devices', 'android-play', 'esp32', 'device-registry']);
  assert.deepEqual(findSettingsTreeNode(tree, 'web').children.map(n => n.id), ['workspace-browser', 'widgets']);
  assert.ok(diagnostics.children.some((n) => n.id === 'diagnostics-logs'));
  assert.ok(diagnostics.children.some((n) => n.id === 'diagnostics-instances'));
  assert.ok(diagnostics.children.some((n) => n.id === 'diagnostics-storage'));
  assert.ok(diagnostics.children.some((n) => n.id === 'diagnostics-performance'));
  assert.ok(diagnostics.children.some((n) => n.id === 'diagnostics-models'));
  assert.ok(diagnostics.children.some((n) => n.id === 'diagnostics-tests'));

  const withoutDev = filterSettingsTree(tree, { showDevOnly: false });
  assert.equal(findSettingsTreeNode(withoutDev, 'diagnostics-tests'), null);
  assert.ok(findSettingsTreeNode(withoutDev, 'diagnostics-logs'));
  assert.ok(findSettingsTreeNode(withoutDev, 'integrations-ssh'));
});

test('active node prefers the deepest existing panel and reveals its ancestor chain', () => {
  assert.deepEqual(resolveSettingsTreeActive(tree, 'harness-codex-models'), { id: 'harness-codex-models', ancestors: ['harness', 'harness-codex'] });
  assert.equal(resolveSettingsTreeActive(tree, 'harness-codex').id, 'harness-codex-keys');
  assert.deepEqual(resolveSettingsTreeActive(tree, 'interface'), { id: 'interface', ancestors: [] });
  assert.deepEqual(resolveSettingsTreeActive(tree, 'interface-notifications'), { id: 'interface-notifications-channels', ancestors: ['interface-notifications'] });
  assert.deepEqual(resolveSettingsTreeActive(tree, 'interface-voice'), { id: 'interface-voice-mic', ancestors: ['interface-voice'] });
  assert.deepEqual(resolveSettingsTreeActive(tree, 'chat-uploads'), { id: 'chat-attachments', ancestors: ['chat'] });
  assert.deepEqual(resolveSettingsTreeActive(tree, 'interface-browser'), { id: 'workspace-browser', ancestors: ['web'] });
  assert.deepEqual(resolveSettingsTreeActive(tree, 'interface-storage'), { id: 'diagnostics-storage', ancestors: ['diagnostics'] });
  assert.deepEqual(resolveSettingsTreeActive(tree, 'harness-overview-diagnostics'), { id: 'diagnostics-models', ancestors: ['diagnostics'] });
  assert.equal(resolveSettingsTreeActive(tree, 'harness').id, 'harness-overview-general');
  assert.equal(resolveSettingsTreeActive(tree, 'unknown'), null);
});

test('expansion is immutable, retains unrelated branches, and supports collapse/reveal', () => {
  const initial = ['interface-notifications'];
  const revealed = settingsTreeExpansion(initial, { type: 'reveal', ancestors: ['harness', 'harness-codex'] });
  assert.deepEqual(initial, ['interface-notifications']);
  assert.deepEqual(revealed, ['interface-notifications', 'harness', 'harness-codex']);
  assert.deepEqual(settingsTreeExpansion(revealed, { type: 'toggle', id: 'harness' }), ['interface-notifications', 'harness-codex']);
  assert.deepEqual(settingsTreeExpansion(initial, { type: 'toggle', id: 'chat' }), ['interface-notifications', 'chat']);
});

test('route controls mode without overwriting chat view-mode state', () => {
  assert.deepEqual(settingsSidebarTransition('chats', 'settings'), { mode: 'settings', entered: true, openTree: true });
  assert.deepEqual(settingsSidebarTransition('settings', 'settings', 'chat-archive'), { mode: 'settings', entered: false, openTree: false });
  assert.deepEqual(settingsSidebarTransition('chats', 'settings', 'harness-codex-models'), { mode: 'settings', entered: true, openTree: false });
  assert.deepEqual(settingsSidebarTransition('settings', 'settings', ''), { mode: 'settings', entered: false, openTree: true });
  for (const panel of ['chat', 'git', 'todo']) assert.equal(settingsSidebarTransition('settings', panel).mode, 'chats');
});

test('harness provider pages fold into one set of leaves that follow the chosen harness', () => {
  assert.equal(harnessIdForSettingsTab(tree, 'harness-codex-models'), 'codex');
  assert.equal(harnessIdForSettingsTab(tree, 'harness-claude'), 'claude');
  assert.equal(harnessIdForSettingsTab(tree, 'harness-overview-plugins'), '');
  assert.equal(harnessIdForSettingsTab(tree, 'interface'), '');
  const folded = foldHarnessProviders(tree, 'codex');
  const harness = folded.find((node) => node.id === 'harness');
  const ids = harness.children.map((node) => node.id);
  assert.equal(ids[0], 'harness-overview');
  assert.ok(!ids.includes('harness-codex'));
  const models = harness.children.find((node) => node.id === 'harness-provider-models');
  assert.equal(models.tab, 'harness-codex-models');
  assert.deepEqual(resolveSettingsTreeActive(folded, 'harness-codex-models'), { id: 'harness-provider-models', ancestors: ['harness'] });
  // An unknown harness falls back to the first provider instead of dropping the pages.
  assert.equal(foldHarnessProviders(tree, '').find((node) => node.id === 'harness').children.length, ids.length);
  // Other subtrees are untouched.
  assert.equal(folded.find((node) => node.id === 'interface'), tree.find((node) => node.id === 'interface'));
});

test('shared AI pages stay separate from the selected provider and chat', () => {
  const arranged = layoutBAiSettingsTree(foldHarnessProviders(tree, 'codex'));
  const ids = group => groupSettingsTree(arranged).find(entry => entry.group === group).nodes.map(node => node.id);
  assert.deepEqual(ids('agents'), ['chat', 'delegations']);
  assert.deepEqual(ids('ai'), [
    'harness-overview-general', 'accounts', 'harness', 'harness-overview-roles',
    'harness-overview-plugins', 'harness-overview-statistics', 'harness-overview-sources', 'chat-aux-ai',
  ]);
  assert.deepEqual(arranged.find(node => node.id === 'harness').children.map(node => node.id), [
    'harness-provider-keys', 'harness-provider-models', 'harness-provider-approvals', 'harness-provider-stats',
  ]);
  assert.deepEqual(resolveSettingsTreeActive(arranged, 'harness'), { id: 'harness-overview-general', ancestors: [] });
  assert.deepEqual(resolveSettingsTreeActive(arranged, 'ai-models'), { id: 'harness-overview-roles', ancestors: [] });
  assert.deepEqual(resolveSettingsTreeActive(arranged, 'ai-stats'), { id: 'harness-overview-statistics', ancestors: [] });
  assert.deepEqual(resolveSettingsTreeActive(arranged, 'harness-codex-stats'), { id: 'harness-provider-stats', ancestors: ['harness'] });
  assert.deepEqual(resolveSettingsTreeActive(arranged, 'accounts'), { id: 'accounts', ancestors: [] });
  assert.deepEqual(resolveSettingsTreeActive(arranged, 'connection-devices'), { id: 'connection-devices', ancestors: ['devices'] });
  assert.equal(harnessIdForSettingsTab(tree, 'ai-models'), '');
});

test('scope filter preserves mixed pages and prunes empty branches without changing the full tree', () => {
  const global = filterSettingsScope(tree, 'global');
  const project = filterSettingsScope(tree, 'project');
  for (const nodes of [global, project]) assert.ok(findSettingsTreeNode(nodes, 'android-play'));
  assert.ok(findSettingsTreeNode(project, 'connection-devices'));
  assert.ok(!findSettingsTreeNode(global, 'connection-devices'));
  assert.ok(!findSettingsTreeNode(project, 'interface'));
  assert.ok(!findSettingsTreeNode(global, 'watcher'));
  assert.equal(filterSettingsScope(tree, 'all'), tree);
});
