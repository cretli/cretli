/**
 * Settings → Workspace in the unified project model (v2): workspaces are part of
 * projects, so the old folder cards give way to a pointer to the Projects panel
 * (folders, roles and appearance are edited there). A legacy install keeps the
 * old cards until its migration.
 */

import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { navigateSpa } from '../../app/appShell/spaNavigationBridge.js';

const NOTICE_CLASS = 'settings-workspace-v2-notice';

/**
 * @param {Element} section the `workspace` settings section
 */
function ensureNotice(section) {
  let notice = section.querySelector(`.${NOTICE_CLASS}`);
  if (!notice) {
    notice = document.createElement('div');
    notice.className = `${NOTICE_CLASS} cr-card cr-settings-card`;
    const text = document.createElement('p');
    text.className = 'settings-hint';
    const button = document.createElement('cr-bar-button');
    button.setAttribute('variant', 'primary');
    button.addEventListener('click', () => {
      void navigateSpa({ panel: 'projects' }, { explicit: true });
    });
    notice.append(text, button);
    section.querySelector('.settings-section-title')?.after(notice);
  }
  notice.querySelector('p').textContent = t('projects.unified.settingsMoved');
  notice.querySelector('cr-bar-button').textContent = t('projects.unified.openProjects');
  return notice;
}

/**
 * Toggle Settings → Workspace between the legacy cards and the Projects pointer.
 * @returns {Promise<void>}
 */
export async function refreshWorkspaceSettingsMode() {
  const section = document.querySelector('.settings-section[data-settings-tab="workspace"]');
  if (!section) return;
  let v2 = false;
  try {
    const res = await cretliApiFetch('/api/projects');
    v2 = res.ok && (await res.json())?.workspaceModel === 'v2';
  } catch {
    v2 = false;
  }
  const box = /** @type {HTMLElement | null} */ (section.querySelector('.settings-workspace-box'));
  const hint = /** @type {HTMLElement | null} */ (section.querySelector('[data-i18n="settings.workspaceSidebarHint"]'));
  if (box) box.hidden = v2;
  if (hint) hint.hidden = v2;
  const notice = /** @type {HTMLElement | null} */ (v2 ? ensureNotice(section) : section.querySelector(`.${NOTICE_CLASS}`));
  if (notice) notice.hidden = !v2;
}
