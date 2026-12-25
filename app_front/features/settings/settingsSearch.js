import { SETTINGS_SEARCH_ALIASES } from './settingsSearchFields.js';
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
    { category: 'diagnostics', tab: 'diagnostics-performance', label: translate('tempFiles.title'),
      section: 'tempFiles', scopes: ['global'],
      keywords: `${translate('tempFiles.enabled')} /tmp tmp temporary files automatic cleanup clean up disk space RAM automatyczne sprzątanie czyszczenie plików tymczasowych miejsce na dysku brak miejsca zwolnij usuń śmieci free space` },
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
        nodeId: node?.id, keywords, scopes: record.scopes || page?.scopes || category.scopes }];
    }),
  ].map(record => {
    const group = translate(settingsSearchResultGroupLabelKey(record));
    const page = SUBCATEGORY_BY_TAB.get(remapSettingsTab(record.tab));
    const pageLabel = page && ('targetId' in record || 'section' in record) ? translate(page.labelKey) : '';
    const path = [...new Set([group, pageLabel])].filter(part => part && part !== record.label).join(' › ');
    const title = normalizeSettingsSearch(record.label);
    const caption = normalizeSettingsSearch(`${path} ${title}`);
    const aliases = 'targetId' in record && !record.nodeId ? ''
      : [record.tab.replaceAll('-', ' '), SETTINGS_SEARCH_ALIASES.get(record.tab)].join(' ');
    const searchText = normalizeSettingsSearch(`${caption} ${record.keywords || ''} ${aliases}`);
    return { ...record, path, title, caption, searchText, words: searchText.split(/[^\p{L}\d]+/u) };
  });
}

// One insertion, deletion, substitution or adjacent transposition, in linear time.
function nearWord(a, b) {
  if (a.length < 5 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length !== b.length) return a.slice(i + Number(a.length > b.length)) === b.slice(i + Number(b.length > a.length));
  return a.slice(i + 1) === b.slice(i + 1)
    || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}

export function searchTerms(query) {
  const phrase = normalizeSettingsSearch(query).replace(/(?:^ustawienia\b|^settings\b)?[\s→›>:»]+/g, ' ').trim();
  return phrase ? [...new Set(phrase.split(' '))] : [];
}

export function filterSettingsSearch(index, query) {
  const terms = searchTerms(query);
  if (!terms.length) return [];
  const phrase = terms.join(' ');
  const hits = [];
  const suggestions = [];
  for (const record of index) {
    if (!terms.every(term => record.searchText.includes(term))) {
      if (!hits.length && terms.every(term => record.searchText.includes(term)
        || (term.length >= 5 && record.words.some(word => nearWord(term, word))))) {
        suggestions.push(record);
      }
      continue;
    }
    // Prefer a named destination over its parent category's broad synonyms.
    const inCaption = terms.every(term => record.caption.includes(term));
    const rank = record.title === phrase ? 0
      : record.title.startsWith(phrase) ? 1
      : terms.every(term => record.title.includes(term)) ? 2
      : inCaption && terms.some(term => record.title.includes(term)) ? 3
      : inCaption && record.nodeId ? 4
      : record.nodeId || record.section ? 5 : 6;
    hits.push({ record, rank });
  }
  if (!hits.length) return suggestions.sort((a, b) => Number(!!b.nodeId) - Number(!!a.nodeId));
  return hits.sort((a, b) => a.rank - b.rank).map(hit => hit.record);
}

export { SETTINGS_CATEGORIES };
