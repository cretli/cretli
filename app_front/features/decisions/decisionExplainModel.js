/**
 * Pure view model of the "Explain" block on a decision card (no Lit, no DOM) so the rules are unit
 * tested in Node: which parts are shown for a response of `POST /api/decisions/:id/explain`.
 */

/** Section order of the AI explanation, matching the server (lib/decisions/decision-explain.js). */
export const EXPLAIN_SECTION_KEYS = Object.freeze(['origin', 'about', 'options', 'freshness']);

export const PLAN_EXPLAIN_SECTION_KEYS = Object.freeze(['about', 'change', 'risk', 'options']);

const KNOWN_REASONS = new Set([
  'card_closed', 'todo_missing', 'scope_changed', 'todo_done', 'todo_status_changed', 'integration_changed', 'blocker_cleared', 'plan_approved',
]);

/**
 * Freshness lines as i18n keys plus variables. `todoTitle` maps a todo id to a readable name.
 *
 * @param {any} freshness `{ stale, reasons: [{ code, todoId, from, to }] }`
 * @param {(id: string) => string} [todoTitle]
 * @returns {{ stale: boolean, lines: Array<{ key: string, vars: Record<string, string> }> }}
 */
export function freshnessView(freshness, todoTitle = (id) => id) {
  const reasons = Array.isArray(freshness?.reasons) ? freshness.reasons : [];
  const lines = reasons.filter((reason) => KNOWN_REASONS.has(reason?.code)).map((reason) => ({
    key: `decisions.explain.reason.${reason.code}`,
    vars: {
      todo: reason.todoId ? todoTitle(String(reason.todoId)) || String(reason.todoId) : '',
      from: String(reason.from || '—'), to: String(reason.to || '—'),
    },
  }));
  const stale = Boolean(freshness?.stale);
  if (stale && !lines.length) lines.push({ key: 'decisions.explain.reason.unknown', vars: { todo: '', from: '', to: '' } });
  return { stale, lines };
}

/**
 * What the explain block shows for one card.
 *
 * @param {{ loading?: boolean, error?: boolean, data?: any } | null | undefined} entry
 * @returns {{
 *   kind: 'idle' | 'loading' | 'error' | 'ready',
 *   aiNotice: '' | 'disabled' | 'unavailable' | 'error',
 *   sections: Array<{ key: string, text: string }>,
 * }}
 */
export function explainStateView(entry) {
  if (!entry) return { kind: 'idle', aiNotice: '', sections: [] };
  if (entry.loading) return { kind: 'loading', aiNotice: '', sections: [] };
  if (entry.error || !entry.data?.ok) return { kind: 'error', aiNotice: '', sections: [] };
  const ai = entry.data.ai || {};
  const sections = ai.sections && typeof ai.sections === 'object'
    ? (Object.hasOwn(ai.sections, 'change') || Object.hasOwn(ai.sections, 'risk') ? PLAN_EXPLAIN_SECTION_KEYS : EXPLAIN_SECTION_KEYS).map((key) => ({ key, text: String(ai.sections[key] || '').trim() })).filter((row) => row.text)
    : [];
  /** @type {'' | 'disabled' | 'unavailable' | 'error'} */
  let aiNotice = '';
  if (ai.enabled === false || ai.status === 'disabled') aiNotice = 'disabled';
  else if (ai.status === 'unavailable') aiNotice = 'unavailable';
  else if (!sections.length) aiNotice = 'error';
  return { kind: 'ready', aiNotice, sections: aiNotice ? [] : sections };
}
