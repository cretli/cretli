import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  SETTINGS_CATEGORIES,
  SETTINGS_GROUPS,
  SETTINGS_SUBCATEGORIES,
  settingsCategoryForTab,
} from '../app_front/features/settings/settingsCategories.js';
import {
  SETTINGS_EMBEDDED_PANELS,
  resolveSettingsSectionTab,
} from '../app_front/features/settings/settingsEmbeddedPanels.js';
import { buildSettingsTree } from '../app_front/features/settings/settingsTreeModel.js';
import { resolveSettingsNodeIcon } from '../app_front/features/settings/settingsTreeIcons.js';
import { SPA_SETTINGS_TABS, parseSpaPath, remapSettingsTab } from '../lib/spa-routes.js';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';

const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

function readDictKey(dict, dotted) {
  return dotted.split('.').reduce((value, key) => value?.[key], dict);
}

test('manifest defines exactly 8 target groups with no advanced catch-all group', () => {
  assert.deepEqual([...SETTINGS_GROUPS], ['app', 'ai', 'workspace', 'development', 'agents', 'automation', 'usage', 'server']);
  assert.equal(SETTINGS_GROUPS.includes('advanced'), false);
  for (const group of SETTINGS_GROUPS) {
    assert.ok(en.settings.categoryGroup[group], `missing EN group label for ${group}`);
    assert.ok(pl.settings.categoryGroup[group], `missing PL group label for ${group}`);
    assert.ok(SETTINGS_CATEGORIES.some((c) => c.group === group), `empty group ${group}`);
  }
  assert.equal(en.settings.categoryGroup.advanced, undefined);
  assert.equal(pl.settings.categoryGroup.advanced, undefined);
});

test('manifest covers every category with icon, scopes, keywords and PL/EN translations', () => {
  for (const c of SETTINGS_CATEGORIES) {
    assert.ok(SETTINGS_GROUPS.includes(c.group), `invalid group ${c.group} on ${c.id}`);
    assert.ok(readDictKey(en, c.labelKey), `missing EN translation ${c.labelKey}`);
    assert.ok(readDictKey(pl, c.labelKey), `missing PL translation ${c.labelKey}`);
    assert.ok(en.settings.category[c.id], `missing en.settings.category[${c.id}]`);
    assert.ok(pl.settings.category[c.id], `missing pl.settings.category[${c.id}]`);
    assert.ok(c.scopes.length && c.icon.startsWith('mdi-') && c.keywords, c.id);
    assert.ok(resolveSettingsNodeIcon(c), c.id);
  }
  assert.equal(settingsCategoryForTab('harness-codex-models')?.id, 'harness');
  assert.equal(settingsCategoryForTab('chat-uploads')?.id, 'chat');
  assert.equal(settingsCategoryForTab('chat-attachments')?.id, 'chat');
  assert.equal(settingsCategoryForTab('interface-browser')?.id, 'web');
  assert.equal(settingsCategoryForTab('interface-storage')?.id, 'diagnostics');
  assert.equal(settingsCategoryForTab('mcp-operator-playbook')?.id, 'integrations');
  assert.equal(settingsCategoryForTab('backups')?.id, 'maintenance');
  assert.equal(settingsCategoryForTab('diagnostics-logs')?.id, 'diagnostics');
});

test('every settings category and subcategory tab is routable in SPA_SETTINGS_TABS with icon and PL/EN translations', () => {
  const allowed = new Set(SPA_SETTINGS_TABS);
  for (const category of SETTINGS_CATEGORIES) {
    const tab = remapSettingsTab(category.tab || category.id);
    assert.equal(allowed.has(tab), true, `missing category tab ${tab} (category ${category.id})`);
    assert.equal(parseSpaPath(`/settings/${category.id}`)?.panel, 'settings', category.id);
    assert.equal(parseSpaPath(`/settings/${tab}`)?.panel, 'settings', tab);
    assert.ok(resolveSettingsNodeIcon(category), category.id);
  }
  for (const sub of SETTINGS_SUBCATEGORIES) {
    const tab = remapSettingsTab(sub.tab);
    assert.equal(allowed.has(tab), true, `missing subcategory tab ${sub.tab}`);
    assert.equal(parseSpaPath(`/settings/${sub.tab}`)?.panel, 'settings', sub.tab);
    assert.ok(resolveSettingsNodeIcon(sub), sub.id);
    assert.ok(readDictKey(en, sub.labelKey), `missing EN translation ${sub.labelKey}`);
    assert.ok(readDictKey(pl, sub.labelKey), `missing PL translation ${sub.labelKey}`);
  }
});

test('every leaf in the Settings tree renders an existing HTML section or an embedded ops/diagnostic panel', () => {
  const tree = buildSettingsTree(SETTINGS_CATEGORIES, SETTINGS_SUBCATEGORIES);
  const leaves = [];
  const collect = (nodes) => {
    for (const node of nodes) {
      if (node.children.length) collect(node.children);
      else leaves.push(node);
    }
  };
  collect(tree);
  assert.ok(leaves.length > 0);
  for (const leaf of leaves) {
    const tab = remapSettingsTab(leaf.tab);
    const embeddedPanel = SETTINGS_EMBEDDED_PANELS[tab];
    if (embeddedPanel) {
      assert.match(html, new RegExp(`id="${embeddedPanel}-panel"`), `missing DOM container #${embeddedPanel}-panel for ${leaf.id}`);
    } else {
      const sectionTab = resolveSettingsSectionTab(tab);
      assert.ok(sectionTab, `no section mapping for leaf ${leaf.id} (${tab})`);
      assert.match(html, new RegExp(`<section[^>]*data-settings-tab="${sectionTab}"`), `missing <section data-settings-tab="${sectionTab}"> for leaf ${leaf.id}`);
    }
  }
});

test('naming collisions are resolved in PL and EN dictionaries', () => {
  assert.equal(pl.settings.tabsChatAttachments, 'Załączniki i przesyłanie');
  assert.equal(en.settings.tabsChatAttachments, 'Attachments & uploads');
  assert.equal(pl.settings.category['workspace-browser'], 'Przeglądarka i zgody');
  assert.equal(en.settings.category['workspace-browser'], 'Browser & consents');
  assert.notEqual(pl.harnessOverviewTabs.statistics, pl.settings.categoryGroup.usage);
  assert.notEqual(en.harnessOverviewTabs.statistics, en.settings.categoryGroup.usage);
  assert.equal(pl.settings.harnessSubtabStats, 'Stan i statystyki');
  assert.equal(en.settings.harnessSubtabStats, 'Status and statistics');
  assert.equal(pl.settings.harnessSubtabModels, 'Lista modeli');
  assert.equal(en.settings.harnessSubtabModels, 'Model list');
});
