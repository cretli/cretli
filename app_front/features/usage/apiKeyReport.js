import { t } from '../../i18n/index.js';
import { apiKeyCycle } from './apiKeyCycle.js';

export const providerName = id => ({ openai: 'OpenAI', anthropic: 'Anthropic', gemini: 'Gemini', openrouter: 'OpenRouter', deepseek: 'DeepSeek' })[id] || id;
export function featureName(row) {
  if (row.feature === 'auto-title') return t('quickReplies.titleCost');
  if (row.feature === 'quick-replies') return t(row.includesTitle ? 'quickReplies.combinedCost' : 'quickReplies.suggestionsCost');
  return row.feature;
}

export function keyPanels(data) {
  const providers = [...new Set(['openai', 'anthropic', ...data.rows.map(row => row.provider)])];
  return providers.map(provider => {
    const storage = 'cretli.usage.budget.' + provider;
    let saved;
    try { saved = JSON.parse(localStorage.getItem(storage) || '{}'); } catch { /* use defaults */ }
    const day = Number.isInteger(saved?.day) && saved.day >= 1 && saved.day <= 31 ? saved.day : 1;
    const budget = Number.isFinite(saved?.budget) && saved.budget >= 0.01 ? saved.budget : 0;
    const cycle = apiKeyCycle(data.today, data.rows.filter(row => row.provider === provider), day, budget);
    return { provider, storage, day, budget, cycle };
  });
}
