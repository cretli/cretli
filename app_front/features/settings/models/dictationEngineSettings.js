/**
 * Settings → Voice: global default of the send bar dictation on Android (server setting
 * `dictationEngine`, see features/voice/crejtVoiceTrigger.js).
 */
import * as api from '../../../core/api/index.js';
import { t } from '../../../i18n/index.js';
import { sharedState, subscribe } from '../../../state/index.js';
import { getGlobalDictationEngine } from '../../voice/crejtVoiceTrigger.js';

export function initDictationEngineSettings() {
  const checkbox = /** @type {(HTMLElement & { checked: boolean }) | null} */ (document.getElementById('settings-crejtvoice-default'));
  const statusEl = document.getElementById('settings-crejtvoice-default-status');
  if (!checkbox) return;

  const sync = () => { checkbox.checked = getGlobalDictationEngine() === 'crejtvoice'; };
  sync();
  subscribe(sharedState.settings, sync);

  checkbox.addEventListener('change', () => {
    const dictationEngine = checkbox.checked ? 'crejtvoice' : 'browser';
    if (statusEl) statusEl.textContent = t('common.saving');
    api
      .patchSettings({ dictationEngine })
      .then((data) => {
        if (!data?.ok) {
          if (statusEl) statusEl.textContent = data?.error || t('lanSettings.saveError');
          sync();
          return;
        }
        sharedState.publishSettings(data);
        if (statusEl) statusEl.textContent = t('common.saved');
      })
      .catch((err) => {
        if (statusEl) statusEl.textContent = err?.message || t('lanSettings.saveError');
        sync();
      });
  });
}
