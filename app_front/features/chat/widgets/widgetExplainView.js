/**
 * Shared advisory AI summary view for decision-bearing chat widgets (`todo` and `consent`).
 * Delegates rendering to `renderAiSummary` (Lit text bindings only, never HTML) so agent-written
 * content cannot inject markup or links.
 */
import { nothing } from 'lit';
import { t } from '../../../i18n/index.js';
import { renderAiSummary } from '../../decisions/aiSummary.js';

const SECTION_KEYS = Object.freeze(['about', 'decision', 'risk']);

/**
 * @typedef {{
 *   open?: boolean,
 *   loading?: boolean,
 *   error?: boolean,
 *   ai?: { enabled?: boolean, status?: string, sections?: Record<string, string> | null } | null,
 * }} WidgetExplainEntry
 */

/**
 * @param {WidgetExplainEntry | undefined | null} entry
 * @param {() => void} [onRetry]
 */
export function renderWidgetExplainPanel(entry, onRetry) {
  if (!entry || !entry.open) return nothing;
  if (entry.loading) {
    return renderAiSummary({
      label: t('decisions.explain.aiLabel'),
      loading: true,
      loadingText: t('chatWidgets.explain.loading'),
    });
  }
  if (entry.error) {
    return renderAiSummary({
      label: t('decisions.explain.aiLabel'),
      error: t('chatWidgets.explain.error'),
      retryLabel: t('chatWidgets.explain.retry'),
      onRetry,
    });
  }
  const ai = entry.ai;
  if (!ai) return nothing;
  if (ai.status === 'disabled') {
    return renderAiSummary({ label: t('decisions.explain.aiLabel'), notice: t('decisions.explain.ai.disabled') });
  }
  if (ai.status === 'unavailable') {
    return renderAiSummary({ label: t('decisions.explain.aiLabel'), notice: t('decisions.explain.ai.unavailable') });
  }
  if (ai.status === 'error') {
    return renderAiSummary({
      label: t('decisions.explain.aiLabel'),
      error: t('decisions.explain.ai.error'),
      retryLabel: t('chatWidgets.explain.retry'),
      onRetry,
    });
  }
  const sections = SECTION_KEYS
    .map((key) => ({ key, title: t(`chatWidgets.explain.section.${key}`), text: String(ai.sections?.[key] || '').trim() }))
    .filter((section) => section.text);
  if (!sections.length) {
    return renderAiSummary({
      label: t('decisions.explain.aiLabel'),
      error: t('decisions.explain.ai.error'),
      retryLabel: t('chatWidgets.explain.retry'),
      onRetry,
    });
  }
  return renderAiSummary({ label: t('decisions.explain.aiLabel'), sections });
}
