import { html } from 'lit';
import { t } from '../../../i18n/index.js';

/** Web-specific fields in a project module editor. */
export function renderWebProjectFields(ed, touchEd) {
  if (!(ed.capabilities || []).includes('web')) return '';
  return html`<fieldset>
    <legend>${t('projects.modules.webProfile')}</legend>
    <label class="check"><input type="checkbox" .checked=${Boolean(ed.web)} @change=${(/** @type {any} */ e) => {
      ed.web = e.target.checked ? { frontendAppId: '', apiAppId: '', serviceAppIds: [], route: '/', tasks: {} } : null; touchEd();
    }}>${t('projects.modules.webEnabled')}</label>
    ${ed.web ? html`
      <div class="row">
        <label>${t('projects.modules.webFrontend')}<cr-bar-input .value=${ed.web.frontendAppId || ''}
          @input=${(/** @type {any} */ e) => { ed.web.frontendAppId = e.target.value || ''; touchEd(); }}></cr-bar-input></label>
        <label>${t('projects.modules.webApi')}<cr-bar-input .value=${ed.web.apiAppId || ''}
          @input=${(/** @type {any} */ e) => { ed.web.apiAppId = e.target.value || ''; touchEd(); }}></cr-bar-input></label>
      </div>
      <div class="row">
        <label>${t('projects.modules.webServices')}<cr-bar-input .value=${(ed.web.serviceAppIds || []).join(', ')}
          @input=${(/** @type {any} */ e) => { ed.web.serviceAppIds = String(e.target.value || '').split(',').map(s => s.trim()).filter(Boolean); touchEd(); }}></cr-bar-input></label>
        <label>${t('projects.modules.webRoute')}<cr-bar-input .value=${ed.web.route || '/'}
          @input=${(/** @type {any} */ e) => { ed.web.route = e.target.value || '/'; touchEd(); }}></cr-bar-input></label>
      </div>
      <p class="hint">${t('projects.modules.webAppsHint')}</p>
      <div class="row">${['build', 'lint', 'test', 'dev', 'e2e'].map(kind => html`
        <label>${t(`projects.modules.webTask.${kind}`)}<cr-bar-input .value=${ed.web.tasks?.[kind] || ''}
          @input=${(/** @type {any} */ e) => { ed.web.tasks = { ...(ed.web.tasks || {}), [kind]: e.target.value || '' }; touchEd(); }}></cr-bar-input></label>`)}</div>
    ` : ''}
  </fieldset>`;
}
