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
 *   widgetId?: string,
 *   chatId?: string,
 *   live?: boolean,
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
  const embedNote = view !== 'status' && view !== 'embed' ? html`<div class="note muted" data-app-note="view">${t('chatWidgets.app.viewUnsupported', { view })}</div>` : nothing;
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
  if (view === 'embed' && model.widget) return renderEmbed(model, label, button, { ...ctx, loadError });
  const noWidget = view === 'embed' ? html`<div class="note muted" data-app-note="no-widget">${t('chatWidgets.app.embedNoWidget')}</div>` : nothing;
  return html`${noWidget}${embedNote}<section class="app-card" data-app-id=${model.appId} data-app-status=${model.status}>
    <div class="head">
      <strong class="title">${model.name}</strong>
      <cr-badge pill class="status" tone=${label.tone}>${t(label.key)}</cr-badge>
    </div>
    ${model.ports.length ? html`<ul class="ports">${model.ports.map((port) => html`<li data-port=${String(port.port)} data-listening=${port.listening ? 'true' : 'false'}>
      <span class="port">:${port.port}</span>
      <span class="muted">${t(port.listening ? 'apps.portListening' : 'apps.portClosed')}${port.bind ? ` · ${port.bind}` : ''}</span>
      ${port.health === 'none' ? nothing : html`<cr-badge pill tone=${port.health === 'ok' ? 'success' : 'error'} class="health" data-health=${port.health}>${t(port.health === 'ok' ? 'chatWidgets.app.healthOk' : 'chatWidgets.app.healthFailing', { code: port.healthCode ?? '–' })}</cr-badge>`}
      ${port.lanUrl ? html`<a href=${port.lanUrl} target="_blank" rel="noopener noreferrer">${t('chatWidgets.app.openLan')}</a>` : nothing}
      ${port.listening ? html`<a href=${port.localUrl} target="_blank" rel="noopener noreferrer">${port.localUrl}</a>` : nothing}
    </li>`)}</ul>` : html`<div class="muted">${t('chatWidgets.app.noPorts')}</div>`}
    ${report.outsideLanSources && model.ports.some(port => port.lanUrl) ? html`<cr-alert tone="warning">${t('chatWidgets.app.vpnWarning')}</cr-alert>` : nothing}
    ${model.external ? html`<div class="muted">${t('chatWidgets.app.externalHint')}</div>` : nothing}
    <div class="actions">
      ${button('start', model.canStart, 'primary')}
      ${button('stop', model.canStop)}
      ${button('restart', model.canRestart)}
    </div>
    ${ctx.error ? html`<cr-alert tone="error" role="alert">${ctx.error}</cr-alert>` : nothing}
    ${loadError ? html`<div class="muted">${t('chatWidgets.app.refreshError')}</div>` : nothing}
  </section>`;
}

/**
 * View `embed` of an app that declares a `widget`: the sandboxed frame while the app runs,
 * otherwise its state and the Start button the human clicks (showing the widget never starts it).
 *
 * @param {Record<string, any>} model
 * @param {{ key: string, tone: string }} label
 * @param {(action: AppWidgetAction, allowed: boolean, variant?: string) => unknown} button
 * @param {AppWidgetViewContext & { loadError?: boolean }} ctx
 */
function renderEmbed(model, label, button, ctx) {
  const widget = /** @type {NonNullable<typeof model.widget>} */ (model.widget);
  const title = widget.title || model.name;
  const head = html`<div class="head">
      <strong class="title">${title}</strong>
      <cr-badge pill class="status" tone=${label.tone}>${t(label.key)}</cr-badge>
    </div>`;
  const footer = html`${ctx.error ? html`<cr-alert tone="error" role="alert">${ctx.error}</cr-alert>` : nothing}
    ${ctx.loadError ? html`<div class="muted">${t('chatWidgets.app.refreshError')}</div>` : nothing}`;
  if (!model.running) {
    return html`<section class="app-card" data-app-id=${model.appId} data-app-status=${model.status} data-app-embed="stopped">
      ${head}
      <div class="muted">${t(model.canStart ? 'chatWidgets.app.embedStopped' : 'chatWidgets.app.embedStoppedExternal')}</div>
      <div class="actions">${button('start', model.canStart, 'primary')}</div>
      ${footer}
    </section>`;
  }
  const listening = model.ports.some((port) => port.port === widget.port && port.listening);
  if (!listening) {
    // Running but the widget port is not open yet: no frame until the app listens.
    return html`<section class="app-card" data-app-id=${model.appId} data-app-status=${model.status} data-app-embed="starting">
      ${head}
      <div class="muted" role="status">${t('chatWidgets.app.embedWaitingPort', { port: widget.port })}</div>
      <div class="actions">${button('stop', model.canStop)}</div>
      ${footer}
    </section>`;
  }
  return html`<section class="app-card" data-app-id=${model.appId} data-app-status=${model.status} data-app-embed="running">
    ${head}
    <cr-app-embed
      widget-id=${ctx.widgetId || ''}
      chat-id=${ctx.chatId || ''}
      frame-title=${title}
      frame-height=${widget.height ? String(widget.height) : nothing}
      ?live=${ctx.live === true}
    ></cr-app-embed>
    <div class="actions">${button('restart', model.canRestart)}${button('stop', model.canStop)}</div>
    ${footer}
  </section>`;
}
