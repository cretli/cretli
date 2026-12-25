import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSettingsSearchIndex, filterSettingsSearch, settingsSearchResultGroupLabelKey, SETTINGS_CATEGORIES } from '../app_front/features/settings/settingsSearch.js';
import { SETTINGS_SUBCATEGORIES } from '../app_front/features/settings/settingsCategories.js';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';
const index = buildSettingsSearchIndex(SETTINGS_CATEGORIES, [
  { tab: 'interface-notifications', label: 'Powiadomienia dźwiękowe', targetId: 0 },
  { tab: 'harness-codex-keys', label: 'API key' },
  { tab: 'unknown', label: 'Ignored' },
], key => key);
test('search uses translated static labels, accent folding and all query terms', () => {
  const results = filterSettingsSearch(index, 'dzwiekowe powiadomienia');
  assert.equal(results.length, 1);
  assert.equal(results[0].tab, 'interface-notifications');
  assert.equal(results[0].targetId, 0);
  assert.equal(filterSettingsSearch(index, 'dzwiekowe absent').length, 0);
});

const translate = (dictionary) => (key) => key.split('.').reduce((value, part) => value?.[part], dictionary);

test('all report B phrases resolve to their settings tabs and scopes in both languages', () => {
  const scenarios = [
    ['klucze Claude', 'Claude keys', [['harness-claude-keys', 'global']]],
    ['model nowego czatu', 'new chat model', [['harness', 'global', 'browser']]],
    ['recenzenci planu', 'plan reviewers', [['delegations-review', 'folder']]],
    ['model Watchera', 'Watcher model', [['watcher-settings', 'folder']]],
    ['model tytułów', 'title model', [['chat-titles', 'global']]],
    ['wyjątek doboru', 'model override', [['harness-overview-roles', 'global'], ['watcher-settings', 'folder']]],
    ['limit modelu', 'model limit', [['harness-claude-stats', 'global'], ['harness-overview-diagnostics', 'global']]],
    ['klucze Codex', 'Codex keys', [['harness-codex-keys', 'global']]],
  ];
  for (const [dictionary, languageIndex] of [[pl, 0], [en, 1]]) {
    const t = translate(dictionary);
    const subcategoryRecords = SETTINGS_SUBCATEGORIES.map((node) => ({ nodeId: node.id, tab: node.tab, label: t(node.labelKey) }));
    const searchIndex = buildSettingsSearchIndex(SETTINGS_CATEGORIES, subcategoryRecords, t);
    for (const scenario of scenarios) {
      const results = filterSettingsSearch(searchIndex, scenario[languageIndex]);
      for (const [tab, ...scopes] of scenario[2]) {
        assert.ok(results.some((record) => record.tab === tab && scopes.every((scope) => record.scopes.includes(scope))), `${scenario[languageIndex]} -> ${tab} (${scopes.join(', ')})`);
      }
    }
    const roles = searchIndex.find((record) => record.nodeId === 'harness-overview-roles');
    const statistics = searchIndex.find((record) => record.nodeId === 'harness-overview-statistics');
    assert.equal(t(settingsSearchResultGroupLabelKey(roles)), t('harnessOverviewTabs.roles'));
    assert.equal(t(settingsSearchResultGroupLabelKey(statistics)), t('harnessOverviewTabs.statistics'));
    assert.notEqual(t(settingsSearchResultGroupLabelKey(roles)), t('settings.category.harness'));
    assert.notEqual(t(settingsSearchResultGroupLabelKey(statistics)), t('settings.category.harness'));
    // Field labels captured from those tabs follow the layout B menu as well.
    const fieldIndex = buildSettingsSearchIndex(SETTINGS_CATEGORIES, [
      { tab: 'harness-overview-roles', label: 'Rotation', targetId: 0 },
      { tab: 'harness-overview-statistics', label: 'Window', targetId: 1 },
      { tab: 'harness-claude-keys', label: 'API key', targetId: 2 },
    ], t);
    const claudeStats = searchIndex.find((record) => record.nodeId === 'harness-claude-stats');
    assert.equal(claudeStats.label, `${t('settings.harnessClaude')} › ${t('settings.harnessSubtabStats')}`);
    const byTarget = (id) => fieldIndex.find((record) => record.targetId === id);
    assert.equal(settingsSearchResultGroupLabelKey(byTarget(0)), 'harnessOverviewTabs.roles');
    assert.equal(settingsSearchResultGroupLabelKey(byTarget(1)), 'harnessOverviewTabs.statistics');
    assert.equal(settingsSearchResultGroupLabelKey(byTarget(2)), 'settings.category.harness');
  }
});

test('field labels on provider pages are prefixed with the provider name', () => {
  for (const dictionary of [pl, en]) {
    const t = translate(dictionary);
    // Same shape as the DOM records built by settingsSearchView.js: no node id.
    const fieldIndex = buildSettingsSearchIndex(SETTINGS_CATEGORIES, [
      { tab: 'harness-claude-keys', label: 'API key', targetId: 0 },
      { tab: 'harness-codex-keys', label: 'API key', targetId: 1 },
      { tab: 'harness-claude', label: 'Enabled', targetId: 2 },
      { tab: 'harness-overview-roles', label: 'Rotation', targetId: 3 },
      { tab: 'harness-claude-stats', label: 'Window', targetId: 4 },
    ], t);
    const byTarget = (id) => fieldIndex.find((record) => record.targetId === id);
    assert.equal(byTarget(0).label, `${t('settings.harnessClaude')} › API key`);
    assert.equal(byTarget(1).label, `${t('settings.harnessCodex')} › API key`);
    assert.equal(byTarget(2).label, `${t('settings.harnessClaude')} › Enabled`);
    assert.equal(byTarget(3).label, 'Rotation');
    assert.deepEqual(byTarget(0).scopes, ['global']);
    // Page synonyms stay on the page entry instead of matching every field.
    assert.equal(filterSettingsSearch(fieldIndex, 'limit modelu').some((record) => record.targetId === 4), false);
  }
});

test('search index excludes input values and secret-bearing objects', () => {
  const secret = 'sk-secret-example-123';
  const records = [{ tab: 'harness-codex-keys', label: 'API key', targetId: 3, value: secret, target: { value: secret }, keywords: secret }];
  const searchIndex = buildSettingsSearchIndex(SETTINGS_CATEGORIES, records, translate(en));
  assert.equal(JSON.stringify(searchIndex).includes(secret), false);
  assert.equal(filterSettingsSearch(searchIndex, secret).length, 0);
});
test('keywords cover dynamic panels without storing field values', () => {
  assert.ok(filterSettingsSearch(index, 'automation').some(r => r.category === 'watcher'));
  assert.ok(filterSettingsSearch(index, 'flota').some(r => r.category === 'integrations'));
  assert.ok(filterSettingsSearch(index, 'ssh').some(r => r.category === 'integrations'));
  assert.ok(filterSettingsSearch(index, 'logi').some(r => r.category === 'diagnostics'));
  assert.ok(filterSettingsSearch(index, 'aktualizacje').some(r => r.category === 'maintenance'));
  assert.ok(filterSettingsSearch(index, 'zalaczniki').some(r => r.category === 'chat'));
  assert.equal(filterSettingsSearch(index, 'secret-token-value').length, 0);
  assert.equal(filterSettingsSearch(index, 'Ignored').length, 0);
  assert.deepEqual(filterSettingsSearch(index, '  '), []);
});

test('settings search resolves reorganized and legacy labels in Polish and English', () => {
  const cases = [
    ['załączniki', 'chat'], ['pliki', 'chat'], ['attachments', 'chat'], ['chat-uploads', 'chat'],
    ['wydajność', 'diagnostics'], ['performance', 'diagnostics'], ['autostart', 'connection'],
    ['nadzorca', 'connection'], ['supervisor', 'watcher'], ['companion', 'connection'],
    ['aktualizacje', 'maintenance'], ['updates', 'maintenance'], ['pamięć', 'diagnostics'],
    ['storage', 'diagnostics'], ['logi', 'diagnostics'], ['instances', 'diagnostics'],
    ['flota', 'integrations'], ['ssh', 'integrations'], ['bezpieczeństwo', 'chat'],
    ['skille', 'workspace-rules'], ['reguły', 'workspace-rules'], ['komendy', 'workspace-rules'],
    ['głos', 'interface-voice'], ['dictation', 'interface-voice'], ['klucze api', 'interface-voice'],
    ['powiadomienia', 'interface-notifications'], ['godziny ciszy', 'interface-notifications'],
    ['przeglądarka', 'web'], ['zgody', 'web'], ['watcher', 'watcher'],
    ['zadania w tle', 'jobs'], ['pobudki', 'wakeups'], ['zużycie', 'usage'], ['limity', 'usage'],
    ['Fire', 'firebase'], ['rozliczenia', 'usage-billing'], ['urządzenia', 'devices'], ['android', 'devices'], ['testowanie', 'devices'], ['ekran', 'devices'], ['esp32', 'devices'], ['parser statusu', 'diagnostics'],
  ];
  for (const [query, category] of cases) {
    assert.ok(filterSettingsSearch(index, query).some(record => record.category === category), `${query} -> ${category}`);
  }
});

test('settings paths and cleanup aliases lead to the most specific destination', () => {
  for (const dictionary of [pl, en]) {
    const t = translate(dictionary);
    const pages = SETTINGS_SUBCATEGORIES.filter(node => !node.devOnly)
      .map(node => ({ nodeId: node.id, tab: node.tab, label: t(node.labelKey) }));
    const records = buildSettingsSearchIndex(SETTINGS_CATEGORIES, pages, t);
    const search = query => filterSettingsSearch(records, query);
    assert.ok(search('Diag').some(result => result.tab === 'diagnostics-performance'));
    assert.equal(search('performance')[0].tab, 'diagnostics-performance');
    for (const query of ['automatic cleanup', '/tmp', 'automatyczne sprzatanie']) {
      assert.equal(search(query)[0].section, 'tempFiles');
    }
    if (dictionary === pl) {
      for (const query of ['Ustawienia → Diagnostyka → Wydajność', 'diag wydaj', 'wydajnosc']) {
        assert.equal(search(query)[0].nodeId, 'diagnostics-performance');
      }
      assert.equal(search('diag tmp')[0].path, 'Diagnostyka › Wydajność');
    }
  }
});

test('lazy controls have translated labels and a searchable destination before opening', async () => {
  const { SETTINGS_SEARCH_FIELDS } = await import('../app_front/features/settings/settingsSearchFields.js');
  for (const dictionary of [pl, en]) {
    const t = translate(dictionary);
    const fields = SETTINGS_SEARCH_FIELDS.map(({ tab, key }, targetId) => {
      const label = t(key);
      assert.ok(label && typeof label === 'string' && !label.includes('{'), key);
      return { tab, label, targetId };
    });
    const records = buildSettingsSearchIndex(SETTINGS_CATEGORIES, fields, t);
    for (const field of fields) {
      assert.ok(filterSettingsSearch(records, field.label).some(r => r.targetId === field.targetId), field.label);
    }
  }
});

test('settings search handles one typo, synonyms and rejects unrelated terms', () => {
  const t = translate(pl);
  const pages = SETTINGS_SUBCATEGORIES.map(node => ({ nodeId: node.id, tab: node.tab, label: t(node.labelKey) }));
  const records = buildSettingsSearchIndex(SETTINGS_CATEGORIES, pages, t);
  for (const q of ['wydajnsc', 'wydajnoscc', 'wydajnośc', 'wydajnsoc', 'wydajxosc', 'diag wydajnsc', 'wolno działa', 'slow']) {
    assert.equal(filterSettingsSearch(records, q)[0]?.tab, 'diagnostics-performance', q);
  }
  assert.equal(filterSettingsSearch(records, 'brak miejsca')[0].section, 'tempFiles');
  assert.equal(filterSettingsSearch(records, 'kopia zapasowa')[0].tab, 'backups');
  assert.deepEqual(filterSettingsSearch(records, 'wydajnsc xyzqqq'), []);
});
