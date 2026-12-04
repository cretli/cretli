/**
 * Lit templates of the `app` chat widget. Stateless: the view model comes from
 * lib/chat-widgets/types/app.js and the host's UI state, so every state renders the same way in
 * node tests and in the browser.
 */
import { html, nothing } from 'lit';
import { t } from '../../../../i18n/index.js';
import { buildAppWidgetModel } from '../../../../../lib/chat-widgets/types/app.js';

/**
 * @typedef {'start' | 'stop' | 'restart'} AppWidgetAction
 * @typedef {{
 *   busyAction?: string,
 *   error?: string,
 *   onAction?: (action: AppWidgetAction) => void,
 * }} AppWidgetViewContext
 */

/** @param {ReturnType<typeof buildAppWidgetModel>} model */
function statusLabel(model) {
  if (!model.found) return { key: '', tone: '' };
  if (model.external) return model.running ? { key: 'apps.statusExternal', tone: 'success' } : { key: 'apps.statusExternalDown', tone: 'error' };
  if (model.running) return { key: 'apps.statusRunning', tone: 'success' };
  if (model.status === 'failed') return { key: 'apps.statusFailed', tone: 'error' };
  return { key: 'apps.statusStopped', tone: '' };
}

/**
 * @param {{ report: Record<string, any> | null, appId: string, view?: string, loadError?: boolean, ctx?: AppWidgetViewContext }} input
 */
export function renderAppWidgetBody({ report, appId, view = 'status', loadError = false, ctx = {} }) {
  const embedNote = view !== 'status' ? html`<div class="note muted" data-app-note="view">${t('chatWidgets.app.viewUnsupported', { view })}</div>` : nothing;
  if (!report) {
    return html`${embedNote}<div class=${loadError ? 'error' : 'muted'} role=${loadError ? 'alert' : nothing}>${t(loadError ? 'chatWidgets.app.loadError' : 'chatWidgets.loading')}</div>`;
  }
  const model = buildAppWidgetModel(report, appId);
  if (!model.found) {
    return html`${embedNote}<section class="app-card" data-app-state="missing" data-app-ref=${model.appId}>
      <strong class="title">${t('chatWidgets.app.notFound')}</strong>
      <div class="muted">${t('chatWidgets.app.notFoundHint', { id: model.appId })}</div>
    </section>`;
  }
  const label = statusLabel(model);
  const busy = Boolean(ctx.busyAction);
  const act = (/** @type {AppWidgetAction} */ action) => () => ctx.onAction?.(action);
  const button = (/** @type {AppWidgetAction} */ action, /** @type {boolean} */ allowed, variant = '') => (allowed
    ? html`<cr-bar-button data-action=${action} variant=${variant || nothing} ?disabled=${busy} @click=${act(action)}>${t(`apps.${action}`)}</cr-bar-button>`
    : nothing);
  return html`${embedNote}<section class="app-card" data-app-id=${model.appId} data-app-status=${model.status}>
    <div class="head">
      <strong class="title">${model.name}</strong>
      <span class="chip status" data-tone=${label.tone}>${t(label.key)}</span>
    </div>
    ${model.ports.length ? html`<ul class="ports">${model.ports.map((port) => html`<li data-port=${String(port.port)} data-listening=${port.listening ? 'true' : 'false'}>
      <span class="port">:${port.port}</span>
      <span class="muted">${t(port.listening ? 'apps.portListening' : 'apps.portClosed')}${port.bind ? ` · ${port.bind}` : ''}</span>
      ${port.health === 'none' ? nothing : html`<span class="chip health" data-health=${port.health}>${t(port.health === 'ok' ? 'chatWidgets.app.healthOk' : 'chatWidgets.app.healthFailing', { code: port.healthCode ?? '–' })}</span>`}
      ${port.listening ? html`<a href=${port.localUrl} target="_blank" rel="noopener noreferrer">${port.localUrl}</a>` : nothing}
    </li>`)}</ul>` : html`<div class="muted">${t('chatWidgets.app.noPorts')}</div>`}
    ${model.external ? html`<div class="muted">${t('chatWidgets.app.externalHint')}</div>` : nothing}
    <div class="actions">
      ${button('start', model.canStart, 'primary')}
      ${button('stop', model.canStop)}
      ${button('restart', model.canRestart)}
    </div>
    ${ctx.error ? html`<div class="error" role="alert">${ctx.error}</div>` : nothing}
    ${loadError ? html`<div class="muted">${t('chatWidgets.app.refreshError')}</div>` : nothing}
  </section>`;
}
