import { html } from 'lit';
import { t } from '../../../i18n/index.js';

/** Preview and task controls attached to a configured Web module. */
export function renderWebProjectCard(panel, mod) {
  if (!mod.web) return '';
  return html`<div class="row">
    <label>${t('projects.modules.webRoute')}<cr-bar-input .value=${panel.webRoutes[mod.id] || mod.web.route || '/'}
      @input=${(/** @type {any} */ e) => { panel.webRoutes = { ...panel.webRoutes, [mod.id]: e.target.value || '/' }; }}></cr-bar-input></label>
    <div class="folder-actions"><cr-bar-button ?disabled=${panel.moduleBusy} @click=${() => panel.openWebPreview(mod)}>${t('projects.modules.webOpen')}</cr-bar-button>
    <cr-bar-button ?disabled=${!(panel.webLeases[mod.id] || []).length} @click=${() => panel.releaseWebPreview(mod)}>${t('projects.modules.webRelease')}</cr-bar-button></div>
  </div><p class="hint">${t('projects.modules.webBrowserHint')}</p>
  ${Object.keys(mod.web.tasks || {}).length ? html`<div class="folder-actions">${Object.entries(mod.web.tasks).map(([kind, label]) => html`
    <cr-bar-button @click=${() => panel.runWebTask(mod, kind)}>${t(`projects.modules.webTask.${kind}`)}: ${label}</cr-bar-button>`)}</div>` : ''}`;
}
