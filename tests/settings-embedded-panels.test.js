import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import {
  SETTINGS_EMBEDDED_PANELS,
  SETTINGS_SECTION_FALLBACK_MAP,
  SETTINGS_USAGE_TAB_VIEWS,
  embeddedPanelForSettingsTab,
  getMountedEmbeddedSettingsPanelId,
  mountEmbeddedSettingsPanel,
  resolveSettingsSectionTab,
  restoreEmbeddedSettingsPanel,
  syncSettingsUsageSubView,
} from '../app_front/features/settings/settingsEmbeddedPanels.js';

/** Minimal DOM mock for verifying panel parking/mounting without a browser. */
function createFakeDocument(panelIds) {
  function makeNode(tag, id = '') {
    const classSet = new Set();
    const node = {
      tagName: tag.toUpperCase(),
      id,
      className: '',
      hidden: false,
      parentNode: null,
      children: [],
      classList: {
        add: (...names) => names.forEach((n) => classSet.add(n)),
        remove: (...names) => names.forEach((n) => classSet.delete(n)),
        contains: (name) => classSet.has(name),
      },
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        child.parentNode = null;
        return child;
      },
      insertBefore(child, ref) {
        if (child.parentNode) child.parentNode.removeChild(child);
        const idx = ref ? this.children.indexOf(ref) : -1;
        child.parentNode = this;
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        return child;
      },
      after(sibling) {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (sibling.parentNode) sibling.parentNode.removeChild(sibling);
        sibling.parentNode = this.parentNode;
        this.parentNode.children.splice(idx + 1, 0, sibling);
      },
      remove() {
        this.parentNode?.removeChild(this);
      },
      querySelector(selector) {
        const queue = [...this.children];
        while (queue.length) {
          const item = queue.shift();
          if (selector === '.settings-content' && item.className.includes('settings-content')) return item;
          if (selector === '.settings-sections' && item.className.includes('settings-sections')) return item;
          if (item.children?.length) queue.push(...item.children);
        }
        return null;
      },
    };
    return node;
  }

  const byId = new Map();
  const body = makeNode('body');
  const settingsPanel = makeNode('div', 'settings-panel');
  const content = makeNode('div');
  content.className = 'settings-content';
  const sections = makeNode('div');
  sections.className = 'settings-sections';
  content.appendChild(sections);
  settingsPanel.appendChild(content);
  body.appendChild(settingsPanel);
  byId.set('settings-panel', settingsPanel);

  for (const panelId of panelIds) {
    const el = makeNode('div', `${panelId}-panel`);
    el.className = 'panel';
    body.appendChild(el);
    byId.set(el.id, el);
  }

  const doc = {
    body,
    getElementById: (id) => {
      if (byId.has(id)) return byId.get(id);
      const stack = [...body.children];
      while (stack.length) {
        const cur = stack.shift();
        if (cur.id === id) return cur;
        if (cur.children?.length) stack.push(...cur.children);
      }
      return null;
    },
    createElement: (tag) => makeNode(tag),
    createComment: (text) => makeNode('#comment', text),
  };
  return { doc, body, sections, byId };
}

test('embedded panel registry covers all 6 ops/diagnostic panels and resolves canonical sections', () => {
  assert.deepEqual(SETTINGS_EMBEDDED_PANELS, {
    'integrations-ssh': 'projects',
    'integrations-fleet': 'fleet',
    'diagnostics-logs': 'logs',
    'diagnostics-instances': 'instances',
    'diagnostics-tests': 'tests',
  });
  // Only genuinely shared multi-view containers (Usage sub-views) remain in SETTINGS_SECTION_FALLBACK_MAP.
  assert.deepEqual(SETTINGS_SECTION_FALLBACK_MAP, {
    'usage-api-keys': 'usage',
    'usage-analytics': 'usage',
    'usage-billing': 'usage',
    'usage-limits': 'usage',
    'usage-delegations': 'usage',
    'usage-settings': 'usage',
  });
  assert.equal(embeddedPanelForSettingsTab('diagnostics-logs'), 'logs');
  assert.equal(embeddedPanelForSettingsTab('diagnostics'), 'logs');
  assert.equal(embeddedPanelForSettingsTab('integrations-ssh'), 'projects');
  assert.equal(embeddedPanelForSettingsTab('workspace'), '');
  assert.equal(resolveSettingsSectionTab('diagnostics-logs'), '');
  assert.equal(resolveSettingsSectionTab('chat-uploads'), 'chat-attachments');
  assert.equal(resolveSettingsSectionTab('chat-attachments'), 'chat-attachments');
  assert.equal(resolveSettingsSectionTab('chat-quick-commands'), 'chat-quick-commands');
  assert.equal(resolveSettingsSectionTab('chat-widgets'), 'chat-widgets');
  assert.equal(resolveSettingsSectionTab('workspace-docs'), 'workspace-docs');
  assert.equal(resolveSettingsSectionTab('workspace-rules'), 'workspace-rules');
  assert.equal(resolveSettingsSectionTab('workspace-browser'), 'workspace-browser');
  assert.equal(resolveSettingsSectionTab('interface-browser'), 'workspace-browser');
  assert.equal(resolveSettingsSectionTab('browser'), 'workspace-browser');
  assert.equal(resolveSettingsSectionTab('connection-autostart'), 'connection-autostart');
  assert.equal(resolveSettingsSectionTab('connection-companion'), 'connection-companion');
  assert.equal(resolveSettingsSectionTab('connection-devices'), 'connection-devices');
  assert.equal(resolveSettingsSectionTab('interface-notifications-rules'), 'interface-notifications-rules');
  assert.equal(resolveSettingsSectionTab('interface-voice-authority'), 'interface-voice-authority');
  assert.equal(resolveSettingsSectionTab('interface-voice-engines'), 'interface-voice-engines');
  assert.equal(resolveSettingsSectionTab('maintenance-updates'), 'maintenance-updates');
  assert.equal(resolveSettingsSectionTab('diagnostics-storage'), 'diagnostics-storage');
  assert.equal(resolveSettingsSectionTab('interface-storage'), 'diagnostics-storage');
  assert.equal(resolveSettingsSectionTab('diagnostics-performance'), 'diagnostics-performance');
  assert.equal(resolveSettingsSectionTab('usage-billing'), 'usage');
  assert.equal(resolveSettingsSectionTab('watcher-monitor'), 'watcher');
  assert.equal(resolveSettingsSectionTab('mcp-operator-playbook'), 'mcp-operator');
  assert.deepEqual(Object.keys(SETTINGS_USAGE_TAB_VIEWS), [
    'usage',
    'usage-api-keys',
    'usage-analytics',
    'usage-billing',
    'usage-limits',
    'usage-delegations',
    'usage-settings',
  ]);
});

test('mounting, switching, and restoring embedded panels keeps DOM order and classes clean', () => {
  const { doc, body, sections, byId } = createFakeDocument(['logs', 'fleet', 'projects']);
  const logs = byId.get('logs-panel');
  const fleet = byId.get('fleet-panel');
  const initialOrder = () => body.children.map((n) => n.id);
  assert.deepEqual(initialOrder(), ['settings-panel', 'logs-panel', 'fleet-panel', 'projects-panel']);

  assert.equal(mountEmbeddedSettingsPanel('logs', doc), true);
  assert.equal(getMountedEmbeddedSettingsPanelId(doc), 'logs');
  const host = doc.getElementById('settings-embedded-panel-host');
  assert.ok(host);
  assert.equal(host.hidden, false);
  assert.equal(sections.hidden, true);
  assert.equal(logs.parentNode, host);
  assert.equal(logs.classList.contains('is-settings-embedded'), true);
  assert.equal(logs.classList.contains('active'), true);

  // Switching to another embedded panel restores the previous one in place.
  assert.equal(mountEmbeddedSettingsPanel('fleet', doc), true);
  assert.equal(getMountedEmbeddedSettingsPanelId(doc), 'fleet');
  assert.equal(logs.parentNode, body);
  assert.equal(logs.classList.contains('is-settings-embedded'), false);
  assert.equal(logs.classList.contains('active'), false);
  assert.equal(fleet.parentNode, host);
  assert.equal(fleet.classList.contains('active'), true);

  // Leaving embedded tab restores the panel and shows normal settings sections.
  assert.equal(restoreEmbeddedSettingsPanel(doc), 'fleet');
  assert.equal(getMountedEmbeddedSettingsPanelId(doc), '');
  assert.equal(host.hidden, true);
  assert.equal(sections.hidden, false);
  assert.equal(fleet.parentNode, body);
  assert.equal(fleet.classList.contains('is-settings-embedded'), false);
  assert.equal(fleet.classList.contains('active'), false);
  assert.deepEqual(initialOrder(), ['settings-panel', 'logs-panel', 'fleet-panel', 'projects-panel']);
});

/** Build a richer DOM harness that exercises applySettingsTab end-to-end without a browser. */
function createSettingsTabsDom() {
  function matchesSelector(node, selector) {
    if (selector.startsWith('#')) return node.id === selector.slice(1);
    if (selector === '.settings-content') return node.classList.contains('settings-content');
    if (selector === '.settings-sections') return node.classList.contains('settings-sections');
    if (selector === '.settings-tab') return node.classList.contains('settings-tab');
    if (selector === '.settings-harness-subtab-bar') return node.classList.contains('settings-harness-subtab-bar');
    if (selector === '.settings-section[data-settings-tab]') {
      return node.classList.contains('settings-section') && Boolean(node.dataset.settingsTab);
    }
    if (selector === '.settings-section[data-settings-tab="usage"]') {
      return node.classList.contains('settings-section') && node.dataset.settingsTab === 'usage';
    }
    if (selector === '[data-usage-view]') return node.getAttribute('data-usage-view') !== null;
    if (selector === '[data-usage-view-part]') return node.getAttribute('data-usage-view-part') !== null;
    if (selector === '[data-usage-view-tab]') return node.getAttribute('data-usage-view-tab') !== null;
    if (selector === '[data-settings-footer-for]') return node.getAttribute('data-settings-footer-for') !== null;
    return false;
  }

  function makeElement(tag, { id = '', classes = [], attrs = {}, dataset = {} } = {}) {
    const classSet = new Set(classes);
    const attrMap = new Map(Object.entries(attrs));
    const el = {
      tagName: tag.toUpperCase(),
      id,
      hidden: false,
      parentNode: null,
      children: [],
      dataset: { ...dataset },
      classList: {
        add: (...names) => names.forEach((n) => classSet.add(n)),
        remove: (...names) => names.forEach((n) => classSet.delete(n)),
        toggle: (name, force) => {
          const next = force === undefined ? !classSet.has(name) : Boolean(force);
          if (next) classSet.add(name);
          else classSet.delete(name);
          return next;
        },
        contains: (name) => classSet.has(name),
      },
      get className() {
        return [...classSet].join(' ');
      },
      set className(value) {
        classSet.clear();
        String(value || '').split(/\s+/).filter(Boolean).forEach((n) => classSet.add(n));
      },
      getAttribute: (name) => (attrMap.has(name) ? attrMap.get(name) : null),
      setAttribute: (name, value) => { attrMap.set(name, String(value)); },
      removeAttribute: (name) => { attrMap.delete(name); },
      scrollIntoView: () => {},
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        child.parentNode = null;
        return child;
      },
      insertBefore(child, ref) {
        if (child.parentNode) child.parentNode.removeChild(child);
        const idx = ref ? this.children.indexOf(ref) : -1;
        child.parentNode = this;
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        return child;
      },
      after(sibling) {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (sibling.parentNode) sibling.parentNode.removeChild(sibling);
        sibling.parentNode = this.parentNode;
        this.parentNode.children.splice(idx + 1, 0, sibling);
      },
      remove() {
        this.parentNode?.removeChild(this);
      },
      closest(selector) {
        let cur = this;
        while (cur) {
          if (matchesSelector(cur, selector)) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      querySelectorAll(selector) {
        const out = [];
        const walk = (parent) => {
          for (const child of parent.children) {
            if (matchesSelector(child, selector)) out.push(child);
            if (child.children?.length) walk(child);
          }
        };
        walk(this);
        return out;
      },
      querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
      },
    };
    return el;
  }

  const body = makeElement('body');
  const settingsPanel = makeElement('div', { id: 'settings-panel', classes: ['panel'] });
  const content = makeElement('div', { classes: ['settings-content'] });
  const sectionsWrap = makeElement('div', { classes: ['settings-sections'] });
  body.appendChild(settingsPanel);

  function addTabBar(id, tabs) {
    const bar = makeElement('div', { id, classes: ['settings-tabs'] });
    for (const tab of tabs) {
      bar.appendChild(makeElement('button', {
        classes: ['settings-tab'],
        dataset: { settingsTab: tab },
      }));
    }
    settingsPanel.appendChild(bar);
    return bar;
  }

  const mainBar = addTabBar('settings-tabs', [
    'workspace', 'connection', 'harness', 'interface', 'chat', 'delegations',
    'widgets', 'mcp', 'execution', 'watcher', 'usage', 'wakeups', 'jobs', 'backups', 'diagnostics-logs', 'account',
  ]);
  const interfaceBar = addTabBar('settings-interface-tabs', [
    'interface', 'interface-notifications', 'interface-notifications-rules',
    'interface-terminal', 'interface-voice', 'interface-voice-authority', 'interface-voice-engines',
  ]);
  const chatBar = addTabBar('settings-chat-tabs', [
    'chat', 'chat-quick-commands', 'chat-quick-replies', 'chat-widgets',
    'chat-aux-ai', 'chat-titles', 'chat-archive', 'chat-attachments', 'chat-recovery',
  ]);
  const connectionBar = addTabBar('settings-connection-tabs', [
    'connection', 'connection-certificates', 'connection-network', 'connection-autostart', 'connection-companion', 'connection-devices',
  ]);
  const watcherBar = addTabBar('settings-watcher-tabs', [
    'watcher', 'watcher-monitor', 'watcher-settings', 'watcher-scout', 'watcher-actions',
  ]);
  const mcpBar = addTabBar('settings-mcp-tabs', ['mcp', 'mcp-clients', 'mcp-operator']);
  const mcpOperatorBar = addTabBar('settings-mcp-operator-tabs', [
    'mcp-operator', 'mcp-operator-playbook', 'mcp-operator-proposals', 'mcp-operator-activity', 'mcp-operator-grants',
  ]);

  const sectionTabs = new Set([
    'workspace',
    'workspace-docs',
    'workspace-rules',
    'workspace-browser',
    'connection',
    'connection-network',
    'connection-autostart',
    'connection-companion',
    'connection-devices',
    'interface-notifications',
    'interface-notifications-rules',
    'interface-voice',
    'interface-voice-authority',
    'interface-voice-engines',
    'chat',
    'chat-quick-commands',
    'chat-widgets',
    'chat-attachments',
    'usage',
    'watcher',
    'mcp-operator',
    'backups',
    'maintenance-updates',
    'diagnostics-storage',
    'diagnostics-performance',
    'account',
  ]);
  const sectionsByTab = new Map();
  for (const tab of sectionTabs) {
    const section = makeElement('section', {
      id: tab === 'account' ? 'settings-account-section' : (tab === 'maintenance-updates' ? 'settings-updates-section' : ''),
      classes: ['settings-section'],
      dataset: { settingsTab: tab },
    });
    section.hidden = true;
    sectionsWrap.appendChild(section);
    sectionsByTab.set(tab, section);
  }
  const usageSection = sectionsByTab.get('usage');
  const usageViews = new Map();
  const usageParts = new Map();
  const usageTabs = new Map();
  for (const view of ['overview', 'keys', 'analysis', 'billing', 'limits', 'delegations', 'settings']) {
    const tabEl = makeElement('button', { id: `usage-view-tab-${view}`, attrs: { 'data-usage-view-tab': view } });
    usageSection.appendChild(tabEl);
    usageTabs.set(view, tabEl);
  }
  const sharedOverview = makeElement('div', { id: 'usage-view-overview', attrs: { 'data-usage-view': 'overview analysis' } });
  const overviewPart = makeElement('div', { attrs: { 'data-usage-view-part': 'overview' } });
  const analysisPart = makeElement('div', { attrs: { 'data-usage-view-part': 'analysis' } });
  sharedOverview.appendChild(overviewPart);
  sharedOverview.appendChild(analysisPart);
  usageSection.appendChild(sharedOverview);
  usageViews.set('overview', sharedOverview);
  usageParts.set('overview', overviewPart);
  usageParts.set('analysis', analysisPart);
  for (const view of ['keys', 'billing', 'limits', 'delegations', 'settings']) {
    const viewEl = makeElement('div', { id: `usage-view-${view}`, attrs: { 'data-usage-view': view === 'keys' ? 'overview keys' : view } });
    usageSection.appendChild(viewEl);
    usageViews.set(view, viewEl);
  }
  content.appendChild(sectionsWrap);

  const footersBySpec = new Map();
  for (const spec of ['workspace', 'connection', 'connection-network', 'chat-quick-commands']) {
    const footer = makeElement('div', {
      classes: ['cr-page-footer'],
      attrs: { 'data-settings-footer-for': spec },
    });
    footer.hidden = true;
    content.appendChild(footer);
    footersBySpec.set(spec, footer);
  }
  settingsPanel.appendChild(content);

  for (const panelId of Object.values(SETTINGS_EMBEDDED_PANELS)) {
    const panel = makeElement('div', { id: `${panelId}-panel`, classes: ['panel'] });
    body.appendChild(panel);
  }

  const doc = {
    body,
    getElementById(id) {
      if (!id) return null;
      const stack = [body];
      while (stack.length) {
        const cur = stack.shift();
        if (cur.id === id) return cur;
        if (cur.children?.length) stack.push(...cur.children);
      }
      return null;
    },
    querySelectorAll: (selector) => body.querySelectorAll(selector),
    querySelector: (selector) => body.querySelector(selector),
    createElement: (tag) => makeElement(tag),
    createComment: (text) => makeElement('#comment', { id: text }),
  };

  return {
    doc,
    settingsPanel,
    sectionsWrap,
    sectionsByTab,
    footersBySpec,
    usageViews,
    usageParts,
    usageTabs,
    bars: { mainBar, interfaceBar, chatBar, connectionBar, watcherBar, mcpBar, mcpOperatorBar },
  };
}

const SETTINGS_TABS_TEST_STUBS = {
  '/features/settings/settingsCategoryNavigation.js': 'export function initSettingsCategoryNavigation() {}',
  '/features/settings/settingsHarnessPicker.js': 'export function initSettingsHarnessPicker() {}',
  '/core/logging/logger.js': 'export function refreshLogsPanelDom() {}',
  '/features/settings/models/lanSettings.js': 'export function initLanSettings() {}',
  '/features/settings/models/modelSettings.js': 'export function initModelSettings() {} export function refreshModelSettingsPanel() {}',
  '/features/settings/models/harnessModelSettingsPanels.js': 'export const HARNESS_MODEL_SETTINGS_PANELS = []; export async function syncOptionalHarnessPanels() {}',
  '/features/harness-health/harnessHealthCard.js': 'export async function showHarnessStatistics() {}',
  '/features/settings/models/harnessSettings.js': 'export function refreshHarnessSettingsPanel() {}',
  '/features/settings/harnessVersionCard.js': 'export function refreshHarnessVersionCardsForTab() {}',
  '/app/appShell/panelRouter.js': 'export function isStatusParserPanelEnabled() { return false; } export function readRequestedSettingsTab() { return ""; }',
  '/app/appShell/spaNavigationBridge.js': 'export function getSharedSpaNavigation() { return null; }',
  '/app/appShell/panelLoader.js': 'export function callLoadedPanel() {} export function loadSettingsPanel() {}',
};

test('applySettingsTab shows exact section, active state, and footer for maintenance-updates and every fallback tab', async (context) => {
  const hook = registerHooks({
    load(url, loadContext, nextLoad) {
      for (const [suffix, source] of Object.entries(SETTINGS_TABS_TEST_STUBS)) {
        if (url.endsWith(suffix)) {
          return { format: 'module', source, shortCircuit: true };
        }
      }
      return nextLoad(url, loadContext);
    },
  });

  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  const previousLocalStorage = globalThis.localStorage;
  const previousCustomEvent = globalThis.CustomEvent;
  const storage = new Map();
  const dom = createSettingsTabsDom();

  globalThis.document = dom.doc;
  globalThis.window = {
    dispatchEvent() { return true; },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => { storage.set(key, String(value)); },
    removeItem: (key) => { storage.delete(key); },
  };
  globalThis.CustomEvent = class {
    constructor(type, init) {
      this.type = type;
      this.detail = init?.detail;
    }
  };

  context.after(() => {
    hook.deregister();
    globalThis.document = previousDocument;
    globalThis.window = previousWindow;
    globalThis.localStorage = previousLocalStorage;
    globalThis.CustomEvent = previousCustomEvent;
  });

  const { applySettingsTab } = await import(`../app_front/app/appShell/settingsTabs.js?regression=${Date.now()}`);
  const visibleSections = () => [...dom.sectionsByTab.values()].filter((section) => !section.hidden);
  const visibleFooters = () => [...dom.footersBySpec.entries()]
    .filter(([, el]) => !el.hidden)
    .map(([spec]) => spec);
  const activeButtonsIn = (bar) => bar.querySelectorAll('.settings-tab')
    .filter((btn) => btn.classList.contains('active'))
    .map((btn) => btn.dataset.settingsTab);

  const accountSection = dom.sectionsByTab.get('account');
  assert.ok(accountSection);

  // 1. Account login disabled: maintenance-updates shows its own #settings-updates-section, while account stays hidden.
  delete accountSection.dataset.accountEnabled;
  applySettingsTab('maintenance-updates');
  assert.deepEqual(
    visibleSections().map((s) => s.dataset.settingsTab),
    ['maintenance-updates'],
    'maintenance-updates shows its own section independently of accountEnabled',
  );
  assert.equal(dom.settingsPanel.dataset.activeSettingsTab, 'maintenance-updates');
  assert.deepEqual(activeButtonsIn(dom.bars.mainBar), ['backups']);
  assert.deepEqual(visibleFooters(), []);

  applySettingsTab('account');
  assert.deepEqual(
    visibleSections().map((s) => s.dataset.settingsTab),
    [],
    'account tab preserves disabled-account hiding when accountEnabled is not true',
  );

  // 2. Account login enabled: account and maintenance-updates show only their own separate sections.
  accountSection.dataset.accountEnabled = 'true';
  applySettingsTab('account');
  assert.deepEqual(visibleSections().map((s) => s.dataset.settingsTab), ['account']);
  applySettingsTab('maintenance-updates');
  assert.deepEqual(visibleSections().map((s) => s.dataset.settingsTab), ['maintenance-updates']);
  assert.deepEqual(activeButtonsIn(dom.bars.mainBar), ['backups']);

  // 3. Every physically split and renamed section shows ONLY its own section, exact sticky footer,
  //    and exact active button state.
  const splitTabExpectations = [
    ['workspace', 'workspace', ['workspace'], 'workspace'],
    ['workspace-docs', 'workspace-docs', [], 'workspace'],
    ['workspace-rules', 'workspace-rules', [], 'workspace'],
    ['workspace-browser', 'workspace-browser', [], 'workspace'],
    ['interface-browser', 'workspace-browser', [], 'workspace'],
    ['connection', 'connection', ['connection'], 'connection'],
    ['connection-network', 'connection-network', ['connection-network'], 'connection'],
    ['connection-autostart', 'connection-autostart', [], 'connection'],
    ['connection-companion', 'connection-companion', [], 'connection'],
    ['connection-devices', 'connection-devices', [], 'connection'],
    ['interface-notifications', 'interface-notifications', [], 'interface'],
    ['interface-notifications-rules', 'interface-notifications-rules', [], 'interface'],
    ['interface-voice', 'interface-voice', [], 'interface'],
    ['interface-voice-authority', 'interface-voice-authority', [], 'interface'],
    ['interface-voice-engines', 'interface-voice-engines', [], 'interface'],
    ['chat', 'chat', [], 'chat'],
    ['chat-quick-commands', 'chat-quick-commands', ['chat-quick-commands'], 'chat'],
    ['chat-widgets', 'chat-widgets', [], 'chat'],
    ['chat-attachments', 'chat-attachments', [], 'chat'],
    ['chat-uploads', 'chat-attachments', [], 'chat'],
    ['maintenance-updates', 'maintenance-updates', [], 'backups'],
    ['diagnostics-storage', 'diagnostics-storage', [], 'diagnostics-logs'],
    ['interface-storage', 'diagnostics-storage', [], 'diagnostics-logs'],
    ['diagnostics-performance', 'diagnostics-performance', [], 'diagnostics-logs'],
  ];
  for (const accountEnabled of [false, true]) {
    if (accountEnabled) accountSection.dataset.accountEnabled = 'true';
    else delete accountSection.dataset.accountEnabled;

    for (const [tabId, expectedSectionTab, expectedFooters, expectedMainBtn] of splitTabExpectations) {
      applySettingsTab(tabId);
      const shown = visibleSections();
      assert.equal(
        shown.length,
        1,
        `expected exactly 1 visible section for ${tabId} (accountEnabled=${accountEnabled}), got ${shown.map((s) => s.dataset.settingsTab)}`,
      );
      assert.equal(shown[0].dataset.settingsTab, expectedSectionTab, `wrong visible section for ${tabId}`);
      assert.deepEqual(visibleFooters(), expectedFooters, `wrong save footer for ${tabId}`);
      assert.deepEqual(activeButtonsIn(dom.bars.mainBar), [expectedMainBtn], `wrong main button for ${tabId}`);
    }
  }

  // 4. All 6 Usage tree leaves immediately switch to the matching Usage sub-view synchronously.
  for (const [usageTab, expectedView] of Object.entries(SETTINGS_USAGE_TAB_VIEWS)) {
    applySettingsTab(usageTab);
    assert.deepEqual(visibleSections().map((s) => s.dataset.settingsTab), ['usage']);
    assert.deepEqual(visibleFooters(), []);
    assert.deepEqual(activeButtonsIn(dom.bars.mainBar), ['usage']);
    assert.equal(dom.usageViews.get('keys').hidden, !['overview', 'keys'].includes(expectedView));
    assert.equal(dom.usageTabs.get(expectedView).getAttribute('aria-selected'), 'true', `usage tab ${usageTab}`);
    if (expectedView === 'overview' || expectedView === 'analysis') {
      assert.equal(dom.usageViews.get('overview').hidden, false, `${usageTab} shows shared ledger view`);
      assert.equal(dom.usageParts.get(expectedView).hidden, false, `${usageTab} shows ${expectedView} part`);
      assert.equal(
        dom.usageParts.get(expectedView === 'overview' ? 'analysis' : 'overview').hidden,
        true,
        `${usageTab} hides opposite part`,
      );
      for (const other of ['billing', 'limits', 'delegations', 'settings']) {
        assert.equal(dom.usageViews.get(other).hidden, true, `${usageTab} hides ${other}`);
      }
    } else {
      assert.equal(dom.usageViews.get('overview').hidden, true, `${usageTab} hides shared ledger view`);
      assert.equal(dom.usageViews.get(expectedView).hidden, false, `${usageTab} shows ${expectedView}`);
      for (const other of ['billing', 'limits', 'delegations', 'settings']) {
        if (other !== expectedView) assert.equal(dom.usageViews.get(other).hidden, true, `${usageTab} hides ${other}`);
      }
    }
  }
  assert.equal(syncSettingsUsageSubView('usage-billing', dom.doc), 'billing');

  // Verify visible sub-tab bars highlight exact split buttons.
  applySettingsTab('interface-notifications-rules');
  assert.deepEqual(activeButtonsIn(dom.bars.interfaceBar), ['interface-notifications-rules']);
  applySettingsTab('interface-voice-authority');
  assert.deepEqual(activeButtonsIn(dom.bars.interfaceBar), ['interface-voice-authority']);
  applySettingsTab('interface-voice-engines');
  assert.deepEqual(activeButtonsIn(dom.bars.interfaceBar), ['interface-voice-engines']);
  applySettingsTab('chat-quick-commands');
  assert.deepEqual(activeButtonsIn(dom.bars.chatBar), ['chat-quick-commands']);
  applySettingsTab('chat-widgets');
  assert.deepEqual(activeButtonsIn(dom.bars.chatBar), ['chat-widgets']);
  applySettingsTab('chat-attachments');
  assert.deepEqual(activeButtonsIn(dom.bars.chatBar), ['chat-attachments']);
  applySettingsTab('connection-autostart');
  assert.deepEqual(activeButtonsIn(dom.bars.connectionBar), ['connection-autostart']);
  applySettingsTab('connection-companion');
  assert.deepEqual(activeButtonsIn(dom.bars.connectionBar), ['connection-companion']);
  applySettingsTab('connection-devices');
  assert.deepEqual(activeButtonsIn(dom.bars.connectionBar), ['connection-devices']);

  // Non-fallback multi-tab sections keep exact single-button active state (no double activation).
  applySettingsTab('watcher-monitor');
  assert.deepEqual(visibleSections().map((s) => s.dataset.settingsTab), ['watcher']);
  assert.deepEqual(activeButtonsIn(dom.bars.watcherBar), ['watcher-monitor']);

  applySettingsTab('mcp-operator-playbook');
  assert.deepEqual(visibleSections().map((s) => s.dataset.settingsTab), ['mcp-operator']);
  assert.deepEqual(activeButtonsIn(dom.bars.mcpBar), ['mcp-operator']);
  assert.deepEqual(activeButtonsIn(dom.bars.mcpOperatorBar), ['mcp-operator-playbook']);

  // Switching from an embedded ops/diagnostic panel back to maintenance-updates restores sections.
  delete accountSection.dataset.accountEnabled;
  applySettingsTab('diagnostics-logs');
  assert.equal(visibleSections().length, 0);
  assert.equal(dom.sectionsWrap.hidden, true);
  assert.deepEqual(visibleFooters(), []);

  applySettingsTab('maintenance-updates');
  assert.equal(dom.sectionsWrap.hidden, false);
  assert.deepEqual(visibleSections().map((s) => s.dataset.settingsTab), ['maintenance-updates']);
});

test('public/index.html isolates every split Settings section without duplicate or neighbor content', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const scss = fs.readFileSync(new URL('../app_front/css/features/settings/_category-navigation.scss', import.meta.url), 'utf8');

  const sectionsFor = (tab) => [...html.matchAll(
    new RegExp(`<section class="settings-section[^"]*"[^>]*data-settings-tab="${tab}"[^>]*>[\\s\\S]*?<\\/section>`, 'g'),
  )].map((m) => m[0]);

  const joined = (tab) => sectionsFor(tab).join('\n');

  // Every physically split / renamed tab has its own section(s) in public/index.html.
  for (const tab of [
    'chat',
    'chat-quick-commands',
    'chat-widgets',
    'chat-attachments',
    'workspace',
    'workspace-docs',
    'workspace-rules',
    'workspace-browser',
    'connection',
    'connection-network',
    'connection-autostart',
    'connection-companion',
    'connection-devices',
    'interface-voice',
    'interface-voice-authority',
    'interface-voice-engines',
    'interface-notifications',
    'interface-notifications-rules',
    'account',
    'maintenance-updates',
    'diagnostics-storage',
    'diagnostics-performance',
  ]) {
    assert.ok(sectionsFor(tab).length >= 1, `missing <section data-settings-tab="${tab}">`);
  }

  // Legacy section tab attributes are replaced by canonical ids.
  for (const legacy of ['chat-uploads', 'interface-browser', 'interface-storage']) {
    assert.equal(sectionsFor(legacy).length, 0, `legacy section data-settings-tab="${legacy}" must be removed`);
  }

  // Chat isolation: General has only core chat checkboxes; Quick commands, Widgets, and Rules are separate.
  assert.match(joined('chat'), /id="auto-name-chat-checkbox"/);
  assert.doesNotMatch(joined('chat'), /id="quick-commands-input"|id="agents-rules-panel"/);
  assert.match(joined('chat-quick-commands'), /id="quick-commands-input"/);
  assert.match(html, /data-settings-footer-for="chat-quick-commands"[\s\S]{0,200}id="quick-commands-save"/);
  assert.doesNotMatch(html, /data-settings-footer-for="chat"/);
  assert.match(joined('workspace-rules'), /id="agents-rules-panel"/);
  for (const file of [
    '../app_front/features/settings/chatWidgetSettings.js',
    '../app_front/features/settings/chatWidgetSecuritySettings.js',
    '../app_front/features/settings/customChatWidgetsSettings.js',
  ]) {
    const src = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.match(src, /data-settings-tab="chat-widgets"/, `${file} mounts into chat-widgets`);
  }

  // Workspace isolation: Docs lives in workspace-docs, not workspace.
  assert.match(joined('workspace-docs'), /<cr-docs-settings>/);
  assert.doesNotMatch(joined('workspace'), /<cr-docs-settings>/);

  // Connection isolation: Network, Autostart/Supervisor, Companion, and Performance are separate.
  assert.match(joined('connection'), /id="lan-host-input"/);
  assert.match(joined('connection-network'), /class="network-settings-root/);
  assert.doesNotMatch(joined('connection-network'), /autostart-settings-root|cr-supervisor-settings|companion-settings-root/);
  assert.match(joined('connection-autostart'), /autostart-settings-root/);
  assert.match(joined('connection-autostart'), /<cr-supervisor-settings>/);
  assert.match(joined('connection-companion'), /companion-settings-root/);
  assert.match(joined('connection-devices'), /<cr-android-device-settings>/);
  assert.match(joined('device-registry'), /<cr-registered-devices-settings>/);

  // Voice isolation: Mic/dictation, Voice authority, and Voice API keys are separate.
  assert.match(joined('interface-voice'), /id="settings-crejtvoice-default"/);
  assert.match(joined('interface-voice'), /id="voice-mic-diagnostics-body"/);
  assert.doesNotMatch(joined('interface-voice'), /openai-api-key-input|azure-speech-key-input|gemini-api-key-input/);
  assert.match(joined('interface-voice-authority'), /id="voice-authority-settings-root"/);
  assert.match(joined('interface-voice-engines'), /id="openai-api-key-input"/);
  assert.match(joined('interface-voice-engines'), /id="azure-speech-key-input"/);
  assert.match(joined('interface-voice-engines'), /id="gemini-api-key-input"/);

  // Notifications isolation: Channels & quiet hours vs Rules & events.
  assert.match(joined('interface-notifications'), /id="pwa-push-checkbox"/);
  assert.match(joined('interface-notifications'), /id="pwa-quiet-options"/);
  assert.match(joined('interface-notifications'), /id="pwa-inapp-options"/);
  assert.match(joined('interface-notifications'), /id="pwa-subchat-options"/);
  assert.doesNotMatch(joined('interface-notifications'), /id="pwa-push-options"|id="notification-center-options"/);
  assert.match(joined('interface-notifications-rules'), /id="pwa-push-options"/);
  assert.match(joined('interface-notifications-rules'), /id="notification-center-options"/);

  // Account vs Maintenance updates isolation.
  assert.match(joined('account'), /id="account-logout-btn"/);
  assert.doesNotMatch(joined('account'), /id="settings-app-update"/);
  assert.match(joined('maintenance-updates'), /id="settings-app-update"/);
  assert.doesNotMatch(joined('maintenance-updates'), /id="account-logout-btn"/);

  // Usage inline tab bar stays in markup for non-tree mode and is hidden by CSS when Settings tree is active.
  assert.match(joined('usage'), /class="cr-tabs settings-usage-views"/);
  assert.match(scss, /body\[data-sidebar-mode="settings"\][\s\S]*?#settings-panel \.settings-usage-views\s*\{\s*display:\s*none;\s*\}/);
});
