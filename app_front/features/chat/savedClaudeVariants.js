import { formatModelDisplay } from './modelDisplay.js';

// A session catalog can lag behind Settings. Keep only explicitly enabled
// numbered variants and prefer the provider's metadata whenever present.
export function withSavedClaudeVariants(catalog, keys) {
  const seen = new Set(catalog.map(row => row.value));
  const extra = [];
  for (const value of keys) {
    if (seen.has(value) || !/^claude-[a-z]+-\d+(?:-\d+)*::effort=(low|medium|high|xhigh|max)$/.test(value)) continue;
    const { id, name, effort } = formatModelDisplay(value);
    const group = 'Claude ' + name;
    const variantLabel = effort.toUpperCase();
    extra.push({ value, modelId: id, group, provider: 'anthropic', variantLabel,
      label: group + ' — ' + variantLabel, params: [{ id: 'effort', value: effort }] });
    seen.add(value);
  }
  return extra.length ? [...catalog, ...extra] : catalog;
}
