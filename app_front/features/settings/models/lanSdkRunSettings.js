/**
 * SDK run idle timeout and auto-recovery controls.
 */
import * as api from '../../../core/api/index.js';
import { t } from '../../../i18n/index.js';

/**
 * Applies the SDK run idle timeout and auto-recovery fields of a settings snapshot.
 * @param {any} data
 */
export function applySdkRunSettings(data) {
  const sdkIdleTimeoutInput = document.getElementById('sdk-idle-timeout-seconds-input');
  const sdkIdleTimeoutSaveBtn = document.getElementById('sdk-idle-timeout-save-btn');
  const sdkIdleTimeoutStatusEl = document.getElementById('sdk-idle-timeout-save-status');
  const sdkAutoRecoveryCheckbox = document.getElementById('sdk-auto-recovery-checkbox');
  const sdkAutoRecoveryStatusEl = document.getElementById('sdk-auto-recovery-save-status');
  if (sdkIdleTimeoutInput && Number.isFinite(data.sdkRunIdleTimeoutSeconds)) {
    sdkIdleTimeoutInput.value = String(data.sdkRunIdleTimeoutSeconds);
    sdkIdleTimeoutInput.disabled = !!data.sdkRunIdleTimeoutFromEnv;
  }
  if (sdkIdleTimeoutSaveBtn) {
    sdkIdleTimeoutSaveBtn.disabled = !!data.sdkRunIdleTimeoutFromEnv;
  }
  if (sdkIdleTimeoutStatusEl) {
    sdkIdleTimeoutStatusEl.textContent = data.sdkRunIdleTimeoutFromEnv
      ? t('lanSettings.sdkIdleTimeoutForcedByEnv')
      : '';
  }
  if (sdkAutoRecoveryCheckbox) {
    sdkAutoRecoveryCheckbox.checked = data.sdkRunAutoRecovery !== false;
    sdkAutoRecoveryCheckbox.disabled = !!data.sdkRunAutoRecoveryFromEnv;
  }
  if (sdkAutoRecoveryStatusEl) {
    sdkAutoRecoveryStatusEl.textContent = data.sdkRunAutoRecoveryFromEnv
      ? t('lanSettings.sdkAutoRecoveryForcedByEnv')
      : '';
  }
}

/**
 * Wires the SDK run save and auto-recovery controls.
 * @param {(data: any) => void} applySettingsSnapshot
 */
export function initSdkRunSettings(applySettingsSnapshot) {
  const sdkIdleTimeoutInput = document.getElementById('sdk-idle-timeout-seconds-input');
  const sdkIdleTimeoutSaveBtn = document.getElementById('sdk-idle-timeout-save-btn');
  const sdkIdleTimeoutStatusEl = document.getElementById('sdk-idle-timeout-save-status');
  const sdkAutoRecoveryCheckbox = document.getElementById('sdk-auto-recovery-checkbox');
  const sdkAutoRecoveryStatusEl = document.getElementById('sdk-auto-recovery-save-status');

  if (sdkIdleTimeoutSaveBtn && sdkIdleTimeoutInput) {
    sdkIdleTimeoutSaveBtn.addEventListener('click', () => {
      const seconds = Number(sdkIdleTimeoutInput.value);
      if (!Number.isInteger(seconds) || seconds < 15 || seconds > 86400) {
        if (sdkIdleTimeoutStatusEl) {
          sdkIdleTimeoutStatusEl.textContent = t('lanSettings.sdkIdleTimeoutInvalid');
        }
        return;
      }
      if (sdkIdleTimeoutStatusEl) sdkIdleTimeoutStatusEl.textContent = t('common.saving');
      api.patchSettings({ sdkRunIdleTimeoutSeconds: seconds }).then((data) => {
        if (!data?.ok) {
          if (sdkIdleTimeoutStatusEl) sdkIdleTimeoutStatusEl.textContent = data?.error || t('lanSettings.saveError');
          return;
        }
        applySettingsSnapshot(data);
        if (sdkIdleTimeoutStatusEl && !data.sdkRunIdleTimeoutFromEnv) {
          sdkIdleTimeoutStatusEl.textContent = t('lanSettings.sdkIdleTimeoutSaved');
        }
      }).catch(() => {
        if (sdkIdleTimeoutStatusEl) sdkIdleTimeoutStatusEl.textContent = t('lanSettings.connectionError');
      });
    });
  }

  if (sdkAutoRecoveryCheckbox) {
    sdkAutoRecoveryCheckbox.addEventListener('change', () => {
      if (sdkAutoRecoveryCheckbox.disabled) return;
      if (sdkAutoRecoveryStatusEl) sdkAutoRecoveryStatusEl.textContent = t('common.saving');
      api.patchSettings({ sdkRunAutoRecovery: sdkAutoRecoveryCheckbox.checked }).then((data) => {
        if (!data?.ok) {
          if (sdkAutoRecoveryStatusEl) sdkAutoRecoveryStatusEl.textContent = data?.error || t('lanSettings.saveError');
          return;
        }
        applySettingsSnapshot(data);
        if (sdkAutoRecoveryStatusEl && !data.sdkRunAutoRecoveryFromEnv) {
          sdkAutoRecoveryStatusEl.textContent = t('common.saved');
        }
      }).catch(() => {
        if (sdkAutoRecoveryStatusEl) sdkAutoRecoveryStatusEl.textContent = t('lanSettings.connectionError');
      });
    });
  }
}
