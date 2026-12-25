import { t } from '../../i18n/index.js';
import { navigateSpa } from '../../app/appShell/spaNavigationBridge.js';

/** @param {{id:string,label:string,viaPlan?:boolean,reason?:string}} provider */
export function providerLabel(provider) {
  const plan = provider.viaPlan || provider.reason === 'http_only';
  switch (provider.id) {
    case 'claude': return t(plan ? 'settings.accessClaudePlan' : 'settings.accessClaudeKey');
    case 'codex': return t(plan ? 'settings.accessCodexPlan' : 'settings.accessCodexKey');
    case 'claude-api': return t('settings.accessAnthropic');
    case 'openai': return t('settings.accessOpenAi');
    case 'ollama': return t('settings.accessLocal');
    default: return provider.label;
  }
}

/** @param {string} provider */
export function keySettingsTabForProvider(provider) {
  if (provider === 'gemini' || provider === 'openai') return 'interface-voice-engines';
  if (provider === 'claude-api') return 'harness-claude-keys';
  return provider ? `harness-${provider}-keys` : 'harness';
}

/** @param {string} prefix */
export function wireProviderGuide(prefix) {
  const guide = document.getElementById(prefix + '-access');
  guide?.querySelectorAll?.('[data-access-provider]').forEach(button => {
    const settingsTab = keySettingsTabForProvider(button.getAttribute('data-access-provider') || '');
    button.addEventListener('click', () => {
      void navigateSpa({ panel: 'settings', settingsTab }, { explicit: true });
    });
  });
}
