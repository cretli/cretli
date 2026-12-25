import '../../../components/ui/cr-checkbox.js';
/**
 * Harness recovery offer drawn as a decision card: same frame, kind chip, title, summary and the
 * shared option tiles as the `decision` chat widget, so a provider limit reads like any other
 * question the chat asks the human. The banner owns the state; this element only renders it and
 * reports the choice through callbacks.
 */
import { LitElement, css, html, nothing } from 'lit';
import '../../../components/ui/cr-searchable-select.js';
import { t } from '../../../i18n/index.js';
import { decisionOptionStyles, renderDecisionOptions } from '../../decisions/decisionOptions.js';

export class CrHarnessRecoveryCard extends LitElement {
  static properties = {
    reason: { type: String },
    options: { attribute: false },
    selected: { type: String },
    canArchive: { type: Boolean },
    archive: { type: Boolean },
    onArchiveChange: { attribute: false },
    pending: { type: Boolean },
    loading: { type: Boolean },
    message: { type: String },
    onSelectTarget: { attribute: false },
    onContinue: { attribute: false },
    onRefresh: { attribute: false },
    onStay: { attribute: false },
  };

  static styles = [decisionOptionStyles, css`
    :host { display: block; min-width: 0; }
    .card {
      background: var(--cr-surface); border: 1px solid var(--cr-border-strong); border-radius: var(--cr-radius-lg);
      padding: var(--cr-space-4); font-size: var(--cr-font-size-md); line-height: 1.45; color: var(--cr-text);
    }
    .meta-bar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--cr-space-2); margin: 0 0 var(--cr-space-2); font-size: var(--cr-font-size-xs); }
    .kind {
      display: inline-flex; align-items: center; padding: 0.1rem 0.45rem; border-radius: 999px;
      background: var(--cr-bg); border: 1px solid var(--cr-border-strong); color: var(--cr-text); font-weight: 600; line-height: 1.35;
    }
    .kind[data-reason='limit'] { border-color: var(--cr-warn); color: var(--cr-warn); }
    h3 {
      margin: 0 0 var(--cr-space-2); font-size: var(--cr-font-size-lg); font-weight: 600; line-height: 1.3;
      color: var(--cr-text-strong, var(--cr-text)); overflow-wrap: anywhere;
    }
    .summary { margin: 0 0 var(--cr-space-2); color: var(--cr-text-muted); overflow-wrap: anywhere; }
    .target {
      display: flex; flex-direction: column; gap: var(--cr-space-1); margin: var(--cr-space-2) 0;
      padding: var(--cr-space-2) var(--cr-space-3);
      border-radius: var(--cr-radius-sm); background: var(--cr-bg);
    }
    .target-label { align-self: flex-start; }
    .target cr-searchable-select { display: block; width: 100%; min-width: 0; }
    .status { margin: var(--cr-space-2) 0 0; font-size: var(--cr-font-size-sm); color: var(--cr-text-muted); overflow-wrap: anywhere; }
  `];

  constructor() {
    super();
    this.reason = 'limit';
    /** @type {Array<{ value: string, label: string, group?: string, groupMeters?: object[] }>} */
    this.options = [];
    this.selected = '';
    this.canArchive = false;
    this.archive = false;
    /** @type {((checked: boolean) => void) | null} */
    this.onArchiveChange = null;
    this.pending = false;
    this.loading = false;
    this.message = '';
    /** @type {((value: string) => void) | null} */
    this.onSelectTarget = null;
    /** @type {(() => void) | null} */
    this.onContinue = null;
    /** @type {(() => void) | null} */
    this.onRefresh = null;
    /** @type {(() => void) | null} */
    this.onStay = null;
  }

  /** @param {string} optionId */
  _select(optionId) {
    if (optionId === 'continue') this.onContinue?.();
    else if (optionId === 'refresh') this.onRefresh?.();
    else if (optionId === 'stay') this.onStay?.();
  }

  render() {
    const limit = this.reason === 'limit';
    const hasTargets = this.options.length > 0;
    const target = this.options.find((row) => row.value === this.selected);
    // Without a target the primary tile re-checks availability instead of continuing.
    const primary = hasTargets || this.loading
      ? { id: 'continue', label: t('chat.recoveryContinue'), effect: t('chat.recoveryContinueEffect') }
      : { id: 'refresh', label: t('chat.recoveryRefresh') };
    return html`<article class="card" data-harness-recovery-card data-reason=${this.reason}>
      <div class="meta-bar">
        <span class="kind" data-reason=${this.reason}>${limit ? t('chat.recoveryKindLimit') : t('chat.recoveryKindUnavailable')}</span>
      </div>
      <h3>${limit ? t('chat.recoveryLimit') : t('chat.recoveryUnavailable')}</h3>
      <p class="summary">${t('chat.recoveryOfferHint')}</p>
      ${hasTargets ? html`<div class="target">
        <cr-badge class="target-label" tone="info">${t('chat.recoveryTarget')}</cr-badge>
        <cr-searchable-select .options=${this.options} .value=${this.selected} ?disabled=${this.pending}
          .displayLabel=${[target?.group, target?.label].filter(Boolean).join(' · ')}
          .searchPlaceholder=${t('chat.newSearchModels')} .emptyLabel=${t('chat.newNoMatchingModels')}
          aria-label=${t('chat.recoveryTarget')}
          @cr-change=${(/** @type {CustomEvent} */ event) => this.onSelectTarget?.(String(event.detail?.value || ''))}></cr-searchable-select>
        ${this.canArchive ? html`<cr-checkbox .checked=${this.archive} ?disabled=${this.pending}
          aria-label=${t('chat.recoveryArchive')}
          @cr-change=${(/** @type {CustomEvent} */ event) => this.onArchiveChange?.(event.detail.checked)}
        >${t('chat.recoveryArchive')}</cr-checkbox>` : nothing}
      </div>` : nothing}
      ${renderDecisionOptions({
    options: [primary, { id: 'stay', label: t('chat.recoveryStay'), effect: t('chat.recoveryStayEffect') }],
    recommended: primary.id,
    disabled: this.pending,
    disabledOption: primary.id === 'continue' && !hasTargets ? 'continue' : undefined,
    onSelect: (optionId) => this._select(optionId),
  })}
      ${this.message ? html`<p class="status" role="status">${this.message}</p>` : nothing}
    </article>`;
  }
}

if (!customElements.get('cr-harness-recovery-card')) customElements.define('cr-harness-recovery-card', CrHarnessRecoveryCard);
