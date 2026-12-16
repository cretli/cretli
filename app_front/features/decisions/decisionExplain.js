/**
 * "Explain" on a decision card: the request (`POST /api/decisions/:id/explain`, human session) and
 * the block under the card. The freshness line is deterministic and always shown; the AI sections
 * come from the shared advisory summary block and only appear when the setting is on.
 * Generated only on click; the server caches per card revision.
 */
import { css, html, nothing } from 'lit';
import '../../components/ui/cr-bar-button.js';
import { getCurrentLang, t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { todoWorkspaceQuery } from '../todo/todoWorkspaceScope.js';
import { aiSummaryStyles, renderAiSummary } from './aiSummary.js';
import { explainStateView, freshnessView } from './decisionExplainModel.js';

export const decisionExplainStyles = [aiSummaryStyles, css`
  .decision-explain { margin-top: var(--cr-space-2); min-width: 0; }
  .decision-freshness { margin: 0; font-size: var(--cr-font-size-sm); color: var(--cr-text-muted); }
  .decision-freshness.stale { color: var(--cr-warn); }
  .decision-freshness ul { margin: var(--cr-space-1) 0 0; padding-inline-start: var(--cr-space-4); }
`];

/**
 * Fetch the explanation of one card into `host.explanations[card.id]`.
 *
 * @param {any} host element mixing in DecisionCardHostMixin
 * @param {Record<string, any>} card
 */
export async function requestDecisionExplanation(host, card) {
  host.explanations = { ...(host.explanations || {}), [card.id]: { loading: true } };
  host.requestUpdate();
  try {
    // A card from another project (all-workspaces view) is explained in its own workspace.
    const scope = card.workspaceFolder ? `?workspaceFolder=${encodeURIComponent(String(card.workspaceFolder))}` : todoWorkspaceQuery();
    const response = await cretliApiFetch(`/api/decisions/${encodeURIComponent(card.id)}/explain${scope}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lang: getCurrentLang() }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    host.explanations = { ...host.explanations, [card.id]: { data } };
  } catch {
    host.explanations = { ...host.explanations, [card.id]: { error: true } };
  } finally {
    host.requestUpdate();
  }
}

/** @param {any} host @param {Record<string, any>} card */
export function toggleDecisionExplanation(host, card) {
  if (host.explanations?.[card.id] && !host.explanations[card.id].loading) {
    const next = { ...host.explanations };
    delete next[card.id];
    host.explanations = next;
    host.requestUpdate();
    return;
  }
  void requestDecisionExplanation(host, card);
}

/** The "Explain" / "Hide explanation" button for the card action row. */
export function renderExplainButton(host, card) {
  const open = Boolean(host.explanations?.[card.id]);
  return html`<cr-bar-button data-decision-explain-toggle aria-expanded=${open ? 'true' : 'false'}
    @click=${() => toggleDecisionExplanation(host, card)}>${open ? t('decisions.explain.hide') : t('decisions.explain.button')}</cr-bar-button>`;
}

/** @param {any} host @param {Record<string, any>} card */
export function renderDecisionExplanation(host, card) {
  const entry = host.explanations?.[card.id];
  const view = explainStateView(entry);
  if (view.kind === 'idle') return nothing;
  if (view.kind !== 'ready') {
    return html`<section class="decision-explain" data-decision-explain>${renderAiSummary({
      label: t('decisions.explain.aiLabel'), loading: view.kind === 'loading', loadingText: t('decisions.explain.loading'),
      error: view.kind === 'error' ? t('decisions.explain.error') : '', retryLabel: t('decisions.retry'),
      onRetry: () => void requestDecisionExplanation(host, card),
    })}</section>`;
  }
  const titleOf = (id) => card.todos?.find((todo) => todo.id === id)?.title || id;
  const fresh = freshnessView(entry?.data?.freshness, titleOf);
  return html`<section class="decision-explain" data-decision-explain>
    <div class=${`decision-freshness${fresh.stale ? ' stale' : ''}`} role="status" data-decision-freshness=${fresh.stale ? 'stale' : 'current'}>
      <strong>${fresh.stale ? t('decisions.explain.stale') : t('decisions.explain.current')}</strong>
      ${fresh.lines.length ? html`<ul>${fresh.lines.map((line) => html`<li>${t(line.key, line.vars)}</li>`)}</ul>` : nothing}
    </div>
    ${renderAiSummary({
    label: t('decisions.explain.aiLabel'),
    sections: view.sections.map((section) => ({ ...section, title: t(`decisions.explain.section.${section.key}`) })),
    notice: view.aiNotice ? t(`decisions.explain.ai.${view.aiNotice}`) : '',
  })}
    ${view.aiNotice === 'error' ? html`<button type="button" @click=${() => void requestDecisionExplanation(host, card)}>${t('decisions.retry')}</button>` : nothing}
  </section>`;
}
