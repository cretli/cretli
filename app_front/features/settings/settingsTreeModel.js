import { remapSettingsTab } from '../../../lib/spa-routes.js';
import { SETTINGS_GROUPS } from './settingsCategories.js';

export function buildSettingsTree(categories, subcategories) {
  const nodes = new Map(categories.map((category) => [
    category.id,
    { ...category, tab: category.tab || category.id, children: [] },
  ]));
  for (const child of subcategories) nodes.set(child.id, { ...child, children: [] });
  for (const child of subcategories) nodes.get(child.parent)?.children.push(nodes.get(child.id));
  return categories.map((category) => nodes.get(category.id));
}

/**
 * Filter dev-only leaves out of the tree when developer mode is disabled.
 *
 * @param {any[]} tree
 * @param {{ showDevOnly?: boolean }} [options]
 */
export function filterSettingsTree(tree, options = {}) {
  if (options.showDevOnly !== false) return tree;
  const prune = (nodes) => nodes
    .filter((node) => !node.devOnly)
    .map((node) => (node.children?.length ? { ...node, children: prune(node.children) } : node));
  return prune(tree);
}

// Per-item permissions and integrations can be relevant in either view.
export function matchesSettingsScope(scopes, filter) {
  if (!filter || filter === 'all' || !scopes?.length || scopes.includes('per-item')) return true;
  return scopes.some(scope => filter === 'project'
    ? ['folder', 'workspace'].includes(scope)
    : ['global', 'server', 'browser'].includes(scope));
}

export function filterSettingsScope(tree, filter, inherited = []) {
  if (!filter || filter === 'all') return tree;
  return tree.flatMap(node => {
    const scopes = node.scopes || inherited;
    if (!node.children.length) return matchesSettingsScope(scopes, filter) ? [node] : [];
    const children = filterSettingsScope(node.children, filter, scopes);
    return children.length ? [{ ...node, children }] : [];
  });
}

/**
 * Partition top-level tree nodes into the logical settings groups.
 * `advanced` metadata stays on each node without overriding its logical group.
 *
 * @param {any[]} tree
 * @param {readonly string[]} [groups]
 * @returns {Array<{ group: string, nodes: any[] }>}
 */
export function groupSettingsTree(tree, groups = SETTINGS_GROUPS) {
  return groups.map((group) => ({
    group,
    nodes: tree.filter((node) => node.group === group),
  }));
}

export function resolveSettingsTreeActive(tree, tab) {
  const wanted = remapSettingsTab(tab);
  if (!wanted) return null;
  let match = null;
  const visit = (nodes, ancestors) => {
    for (const node of nodes) {
      const nodeMatches = remapSettingsTab(node.tab) === wanted
        || (Array.isArray(node.matchTabs) && node.matchTabs.some((mt) => remapSettingsTab(mt) === wanted));
      if (nodeMatches) match = { id: node.id, ancestors };
      visit(node.children, [...ancestors, node.id]);
    }
  };
  visit(tree, []);
  return match;
}

/** Explicit collapse wins until navigation changes to another node. */
export function settingsTreeExpansion(expanded, action) {
  const next = new Set(expanded);
  if (action.type === 'toggle') {
    if (next.has(action.id)) next.delete(action.id);
    else next.add(action.id);
  } else if (action.type === 'reveal') {
    for (const id of action.ancestors || []) next.add(id);
  }
  return [...next];
}

export function sidebarModeForPanel(panel) {
  return panel === 'settings' ? 'settings' : 'chats';
}

export function settingsSidebarTransition(previous, panel, tab = '') {
  const mode = sidebarModeForPanel(panel);
  return { mode, openTree: mode === 'settings' && !tab, entered: mode === 'settings' && previous !== mode };
}

const HARNESS_PROVIDER_NODE = /^harness-([a-z]+)$/;

/**
 * Harness id of a per-provider settings tab (`harness-codex-models` -> `codex`),
 * or '' for the overview and every non-harness tab.
 *
 * @param {Array<{ id: string, children: Array<{ id: string, tab: string, children: any[] }> }>} tree
 * @param {string} tab
 */
export function harnessIdForSettingsTab(tree, tab) {
  const root = tree.find((node) => node.id === 'harness');
  const wanted = remapSettingsTab(tab);
  for (const provider of root?.children || []) {
    const id = HARNESS_PROVIDER_NODE.exec(provider.id)?.[1];
    if (!id || id === 'overview') continue;
    if (remapSettingsTab(provider.tab) === wanted || provider.children.some((leaf) => remapSettingsTab(leaf.tab) === wanted)) return id;
  }
  return '';
}

/**
 * The sidebar lists the per-provider pages (Keys, Models, ...) once: the
 * provider branches under Harnesses fold into leaves that point at the
 * provider chosen in the content picker. Other subtrees are returned as is.
 *
 * @param {any[]} tree
 * @param {string} harnessId
 */
export function foldHarnessProviders(tree, harnessId) {
  return tree.map((node) => {
    if (node.id !== 'harness') return node;
    const providers = node.children.filter((child) => HARNESS_PROVIDER_NODE.test(child.id) && child.id !== 'harness-overview');
    if (!providers.length) return node;
    const chosen = providers.find((child) => child.id === `harness-${harnessId}`) || providers[0];
    const leaves = chosen.children.map((leaf) => ({ ...leaf, id: `harness-provider${leaf.id.slice(chosen.id.length)}`, children: [] }));
    return { ...node, children: [...node.children.filter((child) => !providers.includes(child)), ...leaves] };
  });
}

/** Separate shared AI settings from pages that follow the provider picker. */
export function layoutBAiSettingsTree(tree) {
  const harness = tree.find(node => node.id === 'harness');
  const overview = harness?.children.find(node => node.id === 'harness-overview');
  if (!overview) return tree;
  const shared = overview.children.map(node => ({ ...node, group: harness.group }));
  const children = harness.children.filter(node => node !== overview);
  const connections = { ...harness, tab: children[0]?.tab, children };
  const accounts = tree.find(node => node.id === 'accounts');
  const ordered = [
    shared.find(node => node.id === 'harness-overview-general'),
    accounts,
    connections,
    shared.find(node => node.id === 'harness-overview-roles'),
    ...shared.filter(node => !['harness-overview-general', 'harness-overview-roles'].includes(node.id)),
  ].filter(Boolean);
  return tree.flatMap(node => {
    if (node === harness) return ordered;
    return node === accounts ? [] : [node];
  });
}

/**
 * Find a node by id anywhere in a built settings tree.
 *
 * @param {any[]} tree
 * @param {string} id
 */
export function findSettingsTreeNode(tree, id) {
  for (const node of tree) {
    if (node.id === id) return node;
    const found = findSettingsTreeNode(node.children || [], id);
    if (found) return found;
  }
  return null;
}

/**
 * Maximum nesting depth of a subtree (leaf = 1, parent with leaves = 2, etc.).
 *
 * @param {{ children?: any[] } | null | undefined} node
 * @returns {number}
 */
export function maxSettingsSubtreeDepth(node) {
  if (!node) return 0;
  if (!node.children?.length) return 1;
  return 1 + Math.max(...node.children.map(maxSettingsSubtreeDepth));
}
