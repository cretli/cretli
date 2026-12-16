import { remapSettingsTab } from '../../../lib/spa-routes.js';
import { SETTINGS_CATEGORIES, SETTINGS_SUBCATEGORIES, settingsCategoryForTab } from './settingsCategories.js';

const SUBCATEGORY_BY_ID = new Map(SETTINGS_SUBCATEGORIES.map((node) => [node.id, node]));
const SUBCATEGORY_BY_TAB = new Map(SETTINGS_SUBCATEGORIES.map((node) => [remapSettingsTab(node.tab), node]));

export function settingsSearchResultGroupLabelKey(record) {
  const page = SUBCATEGORY_BY_TAB.get(remapSettingsTab(record.tab));
  if (page?.parent === 'harness-overview') return page.labelKey;
  return SETTINGS_CATEGORIES.find(category => category.id === record.category)?.labelKey || `settings.category.${record.category}`;
}

export function normalizeSettingsSearch(text) {
  return String(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ł/g, 'l').replace(/Ł/g, 'L').toLowerCase().trim();
}

/** Records contain labels only; never pass input values or rendered panel HTML. */
export function buildSettingsSearchIndex(categories, labels, translate) {
  return [
    ...categories.map((c) => ({ category: c.id, tab: c.tab || c.id, label: translate(c.labelKey), keywords: c.keywords, scopes: c.scopes })),
    { category: 'harness', tab: 'harness', label: translate('settings.searchNewChatModel'),
      keywords: 'model nowego czatu new chat model', scopes: ['global', 'browser'] },
    ...labels.flatMap((record) => {
      const category = settingsCategoryForTab(record.tab);
      if (!category || !record.label.trim()) return [];
      const node = SUBCATEGORY_BY_ID.get(record.nodeId);
      const keywords = node?.keywords || (node?.id.endsWith('-stats') ? 'limit modelu model limit stan harnessa harness status' : '');
      // Provider subpages share one caption per harness; name the harness so the
      // twelve "Keys" or "Status" results stay distinguishable. Field labels have
      // no node id, so their page is resolved from the tab of their section.
      const page = node || SUBCATEGORY_BY_TAB.get(remapSettingsTab(record.tab));
      // A field on a provider's own page is prefixed too; the page entry is not.
      const providerId = !node && page?.parent === 'harness' ? page.id : page?.parent;
      const provider = SUBCATEGORY_BY_ID.get(providerId);
      const label = provider?.parent === 'harness' && provider.id !== 'harness-overview'
        ? `${translate(provider.labelKey)} › ${record.label}` : record.label;
      return [{ tab: record.tab, label, targetId: record.targetId, category: category.id,
        nodeId: node?.id, keywords, scopes: node?.scopes || category.scopes }];
    }),
  ].map((record) => ({ ...record, searchText: normalizeSettingsSearch(`${record.label} ${record.keywords}`) }));
}

export function filterSettingsSearch(index, query) {
  const terms = normalizeSettingsSearch(query).split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  return index.filter(record => terms.every(term => record.searchText.includes(term)));
}

export { SETTINGS_CATEGORIES };
