/**
 * Shared on-demand AI summary block for places where a human makes a decision. It renders a
 * labelled, advisory-only set of short plain-text sections plus the loading and error states.
 * Text is bound as Lit text (never as HTML), so agent-written content cannot inject markup or links.
 *
 * Used by the decision card "Explain" action (decisionExplain.js). Other decision-like widgets
 * (todo plan approval, consent cards) can render it with their own sections and request.
 */
import { css, html, nothing } from 'lit';

export const aiSummaryStyles = css`
  .ai-summary {
    margin-top: var(--cr-space-2);
    padding: var(--cr-space-2) var(--cr-space-3);
    border: 1px dashed var(--cr-border-strong);
    border-radius: var(--cr-radius-sm);
    background: var(--cr-bg);
    min-width: 0;
  }
  .ai-summary-label {
    display: inline-block;
    font-size: var(--cr-font-size-xs);
    font-weight: 600;
    color: var(--cr-text-muted);
    margin-bottom: var(--cr-space-1);
  }
  .ai-summary-section { margin: var(--cr-space-2) 0 0; }
  .ai-summary-section h5 { margin: 0; font-size: var(--cr-font-size-sm); font-weight: 600; }
  .ai-summary-section p { margin: var(--cr-space-1) 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
  .ai-summary-state { color: var(--cr-text-muted); font-size: var(--cr-font-size-sm); }
  .ai-summary-state.error { color: var(--cr-error); }
`;

/**
 * @param {{
 *   label: string,
 *   sections?: Array<{ key: string, title: string, text: string }>,
 *   loading?: boolean,
 *   loadingText?: string,
 *   error?: string,
 *   retryLabel?: string,
 *   onRetry?: () => void,
 *   notice?: string,
 * }} input
 */
export function renderAiSummary(input) {
  if (input.loading) {
    return html`<p class="ai-summary-state" role="status" data-ai-summary-loading>${input.loadingText || ''}</p>`;
  }
  if (input.error) {
    return html`<p class="ai-summary-state error" role="alert" data-ai-summary-error>${input.error}
      ${input.onRetry ? html`<button type="button" @click=${() => input.onRetry?.()}>${input.retryLabel || ''}</button>` : nothing}</p>`;
  }
  if (input.notice) return html`<p class="ai-summary-state" data-ai-summary-notice>${input.notice}</p>`;
  const sections = input.sections || [];
  if (!sections.length) return nothing;
  return html`<div class="ai-summary" data-ai-summary>
    <span class="ai-summary-label" data-ai-label>${input.label}</span>
    ${sections.map((section) => html`<div class="ai-summary-section" data-ai-section=${section.key}>
      <h5>${section.title}</h5><p>${section.text}</p>
    </div>`)}
  </div>`;
}
