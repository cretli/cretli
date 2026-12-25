import { cardBody, cardContentStyles } from '../../../../components/ui/cr-card.js';
import '../../../../components/ui/cr-alert.js';
import '../../../../components/ui/cr-badge.js';
import { LitElement, css, html, nothing } from 'lit';
import { cretliApiFetch } from '../../../../lib/cretliApiRequest.js';
import { clearHarnessUsageLimit } from '../../../../core/api/index.js';
import { getCurrentLang, t } from '../../../../i18n/index.js';
import '../../../../components/ui/cr-bar-button.js';
import { buildHarnessUnlockWidgetModel } from '../../../../../lib/chat-widgets/types/harness-unlock.js';

/**
 * Lists the active lockouts of one harness and lets the human lift them. Reads once when shown,
 * again on Refresh and after unlocking; it never polls.
 */
export class CrHarnessUnlockWidget extends LitElement {
  static properties = {
    harness: { type: String },
    _model: { state: true },
    _busy: { state: true },
    _notice: { state: true },
    _noticeTone: { state: true },
  };

  static styles = css`
    ${cardContentStyles}
    :host { display: block; min-width: 0; font-size: var(--cr-font-size-md, 0.85rem); color: var(--cr-text); }
    .unlock-card { ${cardBody} }
    ul { margin: 0; padding: 0; list-style: none; }
    li { padding-block: var(--cr-space-2); border-top: 1px solid var(--cr-border); overflow-wrap: anywhere; }
    p { margin: 0; font-size: var(--cr-font-size-sm); line-height: 1.4; }
  `;

  constructor() {
    super();
    this.harness = '';
    /** @type {ReturnType<typeof buildHarnessUnlockWidgetModel> | null} */
    this._model = null;
    this._busy = false;
    this._notice = '';
    this._noticeTone = 'info';
    this._loadSeq = 0;
  }

  connectedCallback() {
    super.connectedCallback();
    void this.load();
  }

  async load() {
    const seq = ++this._loadSeq;
    let payload = null;
    try {
      const response = await cretliApiFetch('/api/usage/plan-limits', { cache: 'no-store' });
      if (response.ok) payload = await response.json();
    } catch { /* shown as unavailable */ }
    if (seq !== this._loadSeq) return;
    this._model = buildHarnessUnlockWidgetModel(payload, this.harness);
  }

  async _unlock() {
    this._busy = true;
    this._notice = '';
    this._noticeTone = 'error';
    let cleared = false;
    try {
      const result = await clearHarnessUsageLimit(this.harness);
      cleared = Boolean(result?.ok);
      if (!result?.ok) this._notice = t('chatWidgets.harnessUnlock.failed');
      else this._noticeTone = result.removed ? 'success' : 'info';
      if (result?.ok) this._notice = t(result.removed ? 'chatWidgets.harnessUnlock.done' : 'chatWidgets.harnessUnlock.nothingRemoved');
    } catch {
      this._notice = t('chatWidgets.harnessUnlock.failed');
    }
    await this.load();
    // A failed request keeps its own message.
    if (cleared && this._model?.lockouts.length) {
      this._noticeTone = 'warn';
      this._notice = t('chatWidgets.harnessUnlock.remaining');
    }
    this._busy = false;
  }

  _rowLabel(row) {
    const scope = t(`chatWidgets.harnessUnlock.scope_${row.scope}`, { name: row.name });
    const reset = row.resetAt ? new Date(row.resetAt).toLocaleString(getCurrentLang(), { dateStyle: 'medium', timeStyle: 'short' }) : '—';
    return t('chatWidgets.harnessUnlock.row', { scope, reset });
  }

  render() {
    const model = this._model;
    const locked = Boolean(model?.lockouts.length);
    return html`<div class="unlock-card">
      <div class="head">
        <strong class="title">${t('chatWidgets.harnessUnlock.title', { harness: this.harness })}</strong>
        ${locked ? html`<cr-badge pill tone="warn">${model.lockouts.length}</cr-badge>` : nothing}
      </div>
      ${!model ? html`<p class="muted">${t('chatWidgets.loading')}</p>` : nothing}
      ${model && !model.available ? html`<p class="muted">${t('chatWidgets.harnessUnlock.unavailable')}</p>` : nothing}
      ${model?.available && !locked ? html`<p class="muted">${t('chatWidgets.harnessUnlock.free')}</p>` : nothing}
      ${locked ? html`
        <ul>${model.lockouts.map((row) => html`<li>${this._rowLabel(row)}</li>`)}</ul>
        <p class="muted">${t('chatWidgets.harnessUnlock.hint')}</p>` : nothing}
      ${this._notice ? html`<cr-alert tone=${this._noticeTone} role="status">${this._notice}</cr-alert>` : nothing}
      <div class="actions">
        ${locked ? html`<cr-bar-button variant="primary" ?disabled=${this._busy} @click=${() => { void this._unlock(); }}>${t('chatWidgets.harnessUnlock.unlock')}</cr-bar-button>` : nothing}
        <cr-bar-button ?disabled=${this._busy} @click=${() => { void this.load(); }}>${t('chatWidgets.harnessUnlock.refresh')}</cr-bar-button>
      </div>
    </div>`;
  }
}

if (!customElements.get('cr-harness-unlock-widget')) customElements.define('cr-harness-unlock-widget', CrHarnessUnlockWidget);
