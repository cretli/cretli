/**
 * The one decision options component: the option buttons, the "Another answer…" field and the
 * done line. Rendered by the shared decision card (Decisions panel and `decision` chat widget) and
 * by the consent cards, so every place that asks a human to pick an option looks and behaves the
 * same. Host elements add `decisionOptionStyles` to their `static styles`.
 */
import { css, html, nothing } from 'lit';
import '../../components/ui/cr-bar-button.js';
import '../../components/ui/cr-bar-textarea.js';
import '../../components/ui/cr-collapsible.js';
import { t } from '../../i18n/index.js';
import { buildDecisionOptionsView, decisionOutcomeView } from './decisionOptionsModel.js';

export const decisionOptionStyles = css`
  .decision-options {
    display: grid;
    /* Fills the row on wide hosts and falls back to one column on narrow ones, never scrolling sideways. */
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr));
    gap: var(--cr-space-2);
    margin: var(--cr-space-2) 0;
    min-width: 0;
  }
  .decision-option {
    display: flex; flex-direction: column; align-items: flex-start; gap: var(--cr-space-1);
    min-width: 0; min-height: var(--cr-control-height);
    padding: var(--cr-space-2) var(--cr-space-3);
    border: 1px solid var(--cr-border-strong); border-radius: var(--cr-radius-sm);
    background: var(--cr-bg); color: var(--cr-text);
    font: inherit; text-align: start; white-space: normal; overflow-wrap: anywhere; cursor: pointer;
    transition: background var(--cr-transition), border-color var(--cr-transition);
  }
  .decision-option.primary { background: var(--cr-primary); border-color: var(--cr-accent); }
  .decision-option.primary:hover:not([disabled]) { background: var(--cr-primary-hover); }
  .decision-option.secondary:hover:not([disabled]) { border-color: var(--cr-accent); }
  .decision-option[disabled] { opacity: 0.6; cursor: default; }
  .decision-option:focus-visible { outline: 2px solid var(--cr-accent); outline-offset: 2px; }
  .decision-option-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--cr-space-2); font-weight: 600; }
  .decision-option-badge {
    font-size: var(--cr-font-size-xs); font-weight: 600; text-transform: uppercase;
    padding: 0 var(--cr-space-1); border: 1px solid currentColor; border-radius: var(--cr-radius-sm);
  }
  .decision-option-effect, .decision-option-continuation { font-size: var(--cr-font-size-sm); }
  /* Multiple choice: tiles toggle, a checkbox mark shows the state and one button confirms the set. */
  .decision-option.multi { background: var(--cr-bg); border-color: var(--cr-border-strong); }
  .decision-option.multi:hover:not([disabled]) { border-color: var(--cr-accent); }
  .decision-option.multi[aria-pressed='true'] { background: var(--cr-primary); border-color: var(--cr-accent); }
  .decision-option.multi[aria-pressed='true']:hover:not([disabled]) { background: var(--cr-primary-hover); }
  .decision-option-check {
    display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto;
    width: 1.1rem; height: 1.1rem; border: 1.5px solid currentColor; border-radius: var(--cr-radius-sm);
  }
  .decision-option-check svg { visibility: hidden; }
  .decision-option.multi[aria-pressed='true'] .decision-option-check svg { visibility: visible; }
  .decision-option.multi[aria-pressed='false'] .decision-option-effect { color: var(--cr-text-muted); }
  .decision-multi-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--cr-space-2); margin: var(--cr-space-2) 0; }
  .decision-multi-hint { font-size: var(--cr-font-size-sm); color: var(--cr-text-muted); }
  .decision-option.secondary .decision-option-effect, .decision-option.secondary .decision-option-continuation { color: var(--cr-text-muted); }
  /* "Another answer…" is a cr-collapsible styled as one more (dashed) option tile. */
  .decision-other {
    margin: var(--cr-space-2) 0;
    border: 1px dashed var(--cr-border-strong); border-radius: var(--cr-radius-sm);
    background: var(--cr-bg); color: var(--cr-text-muted);
    transition: border-color var(--cr-transition);
  }
  .decision-other:hover, .decision-other[open] { border-color: var(--cr-accent); }
  .decision-other[open] { border-style: solid; }
  .decision-other::part(header) { min-height: var(--cr-control-height); color: inherit; }
  .decision-other[open]::part(header) { color: var(--cr-text); }
  .decision-other-heading { display: inline-flex; align-items: center; gap: var(--cr-space-2); font-weight: 600; }
  .decision-other-heading svg { flex: 0 0 auto; }
  .decision-other-body { display: flex; flex-direction: column; gap: var(--cr-space-2); padding-top: var(--cr-space-1); }
  .decision-other cr-bar-textarea { display: block; }
  .decision-other-actions { display: flex; justify-content: flex-end; }
  .decision-outcome { margin: var(--cr-space-2) 0; color: var(--cr-success); overflow-wrap: anywhere; }
  .decision-outcome .decision-outcome-by { color: var(--cr-text-muted); }
  @media (max-width: 600px) {
    .decision-options { grid-template-columns: minmax(0, 1fr); }
  }
`;

/**
 * Option buttons plus the optional free-text answer.
 *
 * @param {{
 *   options?: Array<Record<string, any>>,
 *   recommended?: string,
 *   disabled?: boolean,
 *   disabledOption?: string,
 *   onSelect: (optionId: string) => void,
 *   multi?: { selected: string[], onToggle: (optionId: string) => void, onSubmit: (optionIds: string[]) => void } | null,
 *   other?: { id: string, value?: string, onInput?: (value: string) => void, onSend: (value: string) => void } | null,
 * }} input
 */
export function renderDecisionOptions(input) {
  if (input.multi) return renderMultiDecisionOptions(input);
  const rows = buildDecisionOptionsView(input.options, input.recommended);
  const other = input.other || null;
  return html`<div class="decision-options" role="group" data-decision-options>
    ${rows.map((row) => html`<button type="button" class=${`decision-option ${row.variant}`} data-option-id=${row.id} data-variant=${row.variant}
      ?disabled=${Boolean(input.disabled || input.disabledOption === row.id)} @click=${() => input.onSelect(row.id)}>
      <span class="decision-option-head"><span class="decision-option-label">${row.label}</span>${row.recommended ? html`<span class="decision-option-badge" data-recommended-badge>${t('decisions.option.recommendedBadge')}</span>` : nothing}</span>
      ${row.effect ? html`<span class="decision-option-effect">${row.effect}</span>` : nothing}
      ${row.continuation ? html`<span class="decision-option-continuation" data-continuation=${row.continuation}>${t(`decisions.option.continuation.${row.continuation}`)}</span>` : nothing}
    </button>`)}
  </div>
  ${other ? renderDecisionOther({ ...other, disabled: input.disabled }) : nothing}`;
}

/**
 * Multiple-choice variant: every option is a toggle with a checkbox mark, and one confirm button sends
 * the ticked set. The recommended option keeps its badge but is not preselected, so nothing is sent
 * without a deliberate tick.
 *
 * @param {Parameters<typeof renderDecisionOptions>[0]} input
 */
function renderMultiDecisionOptions(input) {
  const multi = /** @type {NonNullable<typeof input.multi>} */ (input.multi);
  const rows = buildDecisionOptionsView(input.options, input.recommended);
  const selected = new Set(multi.selected || []);
  const count = rows.filter((row) => selected.has(row.id)).length;
  const other = input.other || null;
  return html`<div class="decision-options" role="group" aria-label=${t('decisions.option.multiHint')} data-decision-options data-multi>
    ${rows.map((row) => html`<button type="button" class="decision-option multi" data-option-id=${row.id} data-variant=${row.variant}
      aria-pressed=${selected.has(row.id) ? 'true' : 'false'}
      ?disabled=${Boolean(input.disabled || input.disabledOption === row.id)} @click=${() => multi.onToggle(row.id)}>
      <span class="decision-option-head">
        <span class="decision-option-check" aria-hidden="true"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"></path></svg></span>
        <span class="decision-option-label">${row.label}</span>${row.recommended ? html`<span class="decision-option-badge" data-recommended-badge>${t('decisions.option.recommendedBadge')}</span>` : nothing}</span>
      ${row.effect ? html`<span class="decision-option-effect">${row.effect}</span>` : nothing}
      ${row.continuation ? html`<span class="decision-option-continuation" data-continuation=${row.continuation}>${t(`decisions.option.continuation.${row.continuation}`)}</span>` : nothing}
    </button>`)}
  </div>
  <div class="decision-multi-bar">
    <span class="decision-multi-hint">${t('decisions.option.multiHint')}</span>
    <cr-bar-button variant="primary" data-multi-submit ?disabled=${Boolean(input.disabled) || count === 0}
      @click=${() => { if (count) multi.onSubmit(rows.map((row) => row.id).filter((id) => selected.has(id))); }}>${t('decisions.option.multiSubmit', { count })}</cr-bar-button>
  </div>
  ${other ? renderDecisionOther({ ...other, disabled: input.disabled }) : nothing}`;
}

/**
 * The "Another answer…" field on its own: a collapsed cr-collapsible with the text field and its send
 * button. Shared by the option list above and the swipe deck, which lays out its options itself.
 *
 * @param {{ id: string, value?: string, disabled?: boolean, onInput?: (value: string) => void, onSend: (value: string) => void }} other
 */
export function renderDecisionOther(other) {
  return html`<cr-collapsible class="decision-other" data-decision-other>
    <span slot="heading" class="decision-other-heading">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M12 20h9"></path><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"></path>
      </svg>${t('decisions.option.otherToggle')}</span>
    <div class="decision-other-body">
      <cr-bar-textarea id=${other.id} aria-label=${t('decisions.other')} placeholder=${t('decisions.option.otherPlaceholder')} .value=${other.value || ''}
        @input=${(/** @type {any} */ event) => other.onInput?.(String(event.target.value || ''))}></cr-bar-textarea>
      <div class="decision-other-actions">
        <cr-bar-button variant="primary" data-other-send ?disabled=${Boolean(other.disabled)} @click=${(/** @type {any} */ event) => {
    if (other.disabled) return;
    const field = /** @type {any} */ (event.currentTarget.closest('[data-decision-other]')?.querySelector('cr-bar-textarea'));
    const value = String(field?.value || '').trim();
    if (value) other.onSend(value);
  }}>${t('decisions.sendOther')}</cr-bar-button>
      </div>
    </div>
  </cr-collapsible>`;
}

/**
 * Done line of a decided card: the chosen answer and who resolved it. Empty while the card is open.
 *
 * @param {Record<string, any> | null | undefined} card
 */
export function renderDecisionOutcome(card) {
  const view = decisionOutcomeView(card);
  if (!view) return nothing;
  return html`<p class="decision-outcome" role="status" data-decision-outcome data-resolver=${view.resolver}>
    <strong>${t('decisions.option.chosen', { answer: view.answer })}</strong>
    <span class="decision-outcome-by"> · ${t('decisions.option.resolvedBy', { who: t(`decisions.option.decidedBy.${view.resolver}`) })}</span>
  </p>`;
}
