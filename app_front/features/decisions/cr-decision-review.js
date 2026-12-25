import { projectTodoPicker } from './projectTodoPicker.js';
import { LitElement, css, html } from 'lit';
import '../../components/ui/cr-bar-button.js';
import '../../components/ui/cr-bar-textarea.js';
import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { decisionEvidenceStyles, renderEvidence } from './decisionEvidence.js';
import { OTHER_OPTION_ID, decisionRequestInit, reviewErrorKey, reviewOptions } from './decisionLogic.js';

/**
 * Backlog review: one triage card at a time ("ask one by one"). The card shown is the server-side head of
 * `GET /api/decisions?review=1`; the server also enforces the daily card limit and the one-at-a-time rule
 * (409). This component only shows them, sends the human answer and asks the panel for the next card.
 *
 * Events: `cr-decisions-refresh` (load the next head), `cr-decisions-review-toggle` `{ active: false }` (leave).
 */
class CrDecisionReview extends LitElement {
  static properties = {
    card: { attribute: false },
    pending: { type: Number },
    dailyLimit: { attribute: false },
    loading: { type: Boolean },
    selected: { state: true },
    sending: { state: true },
    message: { state: true },
    tone: { state: true },
    otherText: { state: true },
  };

  static styles = [decisionEvidenceStyles, css`
    :host { display:block; color:var(--cr-text); font-family:var(--cr-font-ui); }
    .bar { display:flex; flex-wrap:wrap; align-items:center; gap:var(--cr-space-2); margin-bottom:var(--cr-space-3); }
    .bar h2 { flex:1 1 auto; font-size:var(--cr-font-size-xl); margin:0; }
    .meta { font-size:var(--cr-font-size-sm); color:var(--cr-text-muted); margin:0; }
    .card { background:var(--cr-surface); border:1px solid var(--cr-border-strong); border-radius:var(--cr-radius-lg); padding:var(--cr-space-4); }
    .card h3 { font-size:var(--cr-font-size-lg); margin:0 0 var(--cr-space-3); overflow-wrap:anywhere; }
    section { margin-top:var(--cr-space-4); }
    .section-title { margin:0 0 var(--cr-space-2); font-size:var(--cr-font-size-xs); font-weight:600; text-transform:uppercase; letter-spacing:0.04em; color:var(--cr-text-muted); }
    .summary { white-space:pre-wrap; overflow-wrap:anywhere; margin:0; }
    .options { display:flex; flex-direction:column; gap:var(--cr-space-2); }
    .option { display:block; width:100%; box-sizing:border-box; text-align:left; min-height:2.75rem; padding:var(--cr-space-2) var(--cr-space-3);
      background:var(--cr-bg); color:var(--cr-text); border:1px solid var(--cr-border-strong); border-radius:var(--cr-radius-md);
      font:inherit; cursor:pointer; transition:border-color var(--cr-transition), background var(--cr-transition); }
    .option:hover { border-color:var(--cr-accent); }
    .option:focus-visible { outline:2px solid var(--cr-accent); outline-offset:2px; }
    .option[aria-pressed="true"] { border-color:var(--cr-accent); background:var(--cr-primary); }
    .option.recommended { border-width:2px; }
    .option-label { display:flex; flex-wrap:wrap; align-items:center; gap:var(--cr-space-2); font-weight:600; }
    .option-effect { display:block; margin-top:var(--cr-space-1); font-size:var(--cr-font-size-sm); color:var(--cr-text-muted); white-space:pre-wrap; overflow-wrap:anywhere; }
    .option[aria-pressed="true"] .option-effect { color:var(--cr-text); }
    .why { margin:var(--cr-space-2) 0 0; font-size:var(--cr-font-size-sm); color:var(--cr-text-muted); white-space:pre-wrap; }
    .actions { display:flex; flex-wrap:wrap; gap:var(--cr-space-2); margin-top:var(--cr-space-3); }
    .message { margin:0 0 var(--cr-space-3); font-size:var(--cr-font-size-sm); color:var(--cr-text-muted); }
    .message[data-tone="error"] { color:var(--cr-error); }
    .message[data-tone="success"] { color:var(--cr-success); }
    .empty { padding:var(--cr-space-4) 0; color:var(--cr-text-muted); }
    cr-bar-textarea { display:block; width:100%; }
    @media (max-width: 600px) {
      .card { padding:var(--cr-space-3); border-radius:var(--cr-radius-md); }
      .actions cr-bar-button { flex:1 1 100%; }
      cr-bar-button::part(control) { min-height:2.75rem; }
    }
  `];

  constructor() {
    super();
    this.card = null;
    this.pending = 0;
    this.dailyLimit = null;
    this.loading = false;
    this.selected = '';
    this.sending = false;
    this.message = '';
    this.tone = '';
    this.otherText = '';
    this.openedAt = Date.now();
    this.shownId = '';
  }

  /** @param {Map<string, unknown>} changed */
  willUpdate(changed) {
    if (changed.has('card') && (this.card?.id || '') !== this.shownId) {
      // A new head card: drop the previous selection and restart the time-on-card measurement.
      this.shownId = this.card?.id || '';
      this.selected = '';
      this.otherText = '';
      this.openedAt = Date.now();
    }
  }

  /** Shows a status line above the card (kept across the switch to the next card). */
  setMessage(message, tone = '') { this.message = message; this.tone = tone; }

  leave() {
    this.dispatchEvent(new CustomEvent('cr-decisions-review-toggle', { bubbles: true, composed: true, detail: { active: false } }));
  }

  next() {
    this.dispatchEvent(new CustomEvent('cr-decisions-refresh', { bubbles: true, composed: true }));
  }

  /**
   * Sends the answer on the human route (session cookie + CSRF through cretliApiFetch). Review mode always
   * shows the full card, so the request counts as an opened-details decision.
   *
   * @param {string} optionId
   * @param {string} [reason]
   */
  async answer(optionId, reason = '') {
    const card = this.card;
    if (!card || this.sending || !optionId) return;
    if (optionId === OTHER_OPTION_ID && !reason.trim()) {
      this.setMessage(t('decisions.review.otherRequired'), 'error');
      return;
    }
    this.sending = true;
    this.setMessage('');
    try {
      const response = await cretliApiFetch(`/api/decisions/${encodeURIComponent(card.id)}`, decisionRequestInit({
        card, optionId, reason, selectedTodoId: projectTodoPicker(this, card).selectedTodoId, gesture: false, detailsOpened: true, openedMs: Date.now() - this.openedAt,
      }, false));
      if (response.ok) {
        this.setMessage(t('decisions.review.answered'), 'success');
        this.next();
        return;
      }
      const body = await response.json().catch(() => ({}));
      this.setMessage(t(reviewErrorKey(response.status, body?.code)), 'error');
      // The card is gone or changed: someone else answered it, so move on to the current head.
      if (response.status === 409) this.next();
    } catch {
      this.setMessage(t('decisions.sendError'), 'error');
    } finally {
      this.sending = false;
    }
  }

  renderOption(option, card) {
    const recommended = option.id === card.recommended;
    return html`<button type="button" class=${recommended ? 'option recommended' : 'option'} data-option-id=${option.id}
      aria-pressed=${this.selected === option.id ? 'true' : 'false'} ?disabled=${this.sending}
      @click=${() => { this.selected = option.id; }}>
      <span class="option-label">${option.label}${recommended ? html`<cr-badge tone="info">${t('decisions.recommended')}</cr-badge>` : ''}</span>
      ${option.effect ? html`<span class="option-effect">${option.effect}</span>` : ''}
    </button>`;
  }

  renderCard(card) {
    const options = reviewOptions(card);
    const picker = projectTodoPicker(this, card);
    return html`<article class="card" data-review-card-id=${card.id} aria-label=${card.title || ''}>
      <h3>${card.title}</h3>
      ${card.summary ? html`<section><h4 class="section-title">${t('decisions.review.context')}</h4><p class="summary">${card.summary}</p></section>` : ''}
      ${(card.evidence || []).length ? html`<section><h4 class="section-title">${t('decisions.review.evidence')}</h4>${card.evidence.map((item) => renderEvidence(item))}</section>` : ''}
      <section>
        <h4 class="section-title">${t('decisions.review.options')}</h4>
        ${picker.view}
        <div class="options" role="group" aria-label=${t('decisions.review.options')}>${options.map((option) => this.renderOption(option, card))}</div>
        ${card.why ? html`<p class="why">${t('decisions.recommended')}: ${card.why}</p>` : ''}
        <div class="actions">
          <cr-bar-button variant="primary" data-testid="review-send" ?disabled=${!this.selected || this.sending || (this.selected === 'start' && picker.required)}
            @click=${() => this.answer(this.selected)}>${t('decisions.review.send')}</cr-bar-button>
        </div>
      </section>
      ${card.otherOption !== null ? html`<section>
        <h4 class="section-title">${t('decisions.other')}</h4>
        <cr-bar-textarea data-testid="review-other" rows="3" aria-label=${t('decisions.other')}
          placeholder=${t('decisions.review.otherPlaceholder')} .value=${this.otherText}
          @input=${(event) => { this.otherText = event.target.value || ''; }}></cr-bar-textarea>
        <div class="actions">
          <cr-bar-button data-testid="review-send-other" ?disabled=${!this.otherText.trim() || this.sending}
            @click=${() => this.answer(OTHER_OPTION_ID, this.otherText)}>${t('decisions.sendOther')}</cr-bar-button>
        </div>
      </section>` : ''}
    </article>`;
  }

  render() {
    const card = this.card;
    const limit = Number.isFinite(this.dailyLimit) ? this.dailyLimit : null;
    return html`<div class="bar">
        <h2>${t('decisions.review.title')}</h2>
        <cr-bar-button data-testid="review-leave" @click=${() => this.leave()}>${t('decisions.review.leave')}</cr-bar-button>
      </div>
      <p class="meta" data-testid="review-progress">${card ? t('decisions.review.progress', { count: this.pending || 1 }) : ''}${card && limit !== null ? ' · ' : ''}${limit !== null ? t('decisions.review.dailyLimit', { limit }) : ''}</p>
      <p class="meta">${t('decisions.review.oneAtATime')}</p>
      ${this.message ? html`<p class="message" role="status" data-tone=${this.tone}>${this.message}</p>` : ''}
      ${card ? this.renderCard(card) : html`<p class="empty">${this.loading ? t('decisions.review.loading') : t('decisions.review.done')}</p>`}`;
  }
}

if (!customElements.get('cr-decision-review')) customElements.define('cr-decision-review', CrDecisionReview);
export { CrDecisionReview };
