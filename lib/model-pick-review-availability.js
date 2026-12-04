/**
 * Review availability diagnosis for `model_pick` (role=review).
 *
 * Pure and additive: it reads the finished pick result (its `diagnosis` rows,
 * which come from the same shared hard-gate validator the picker used, plus
 * `rotation.pool` and `picks`) and never changes the selection, retries,
 * costs or hard excludes. It tells three different situations apart:
 *
 * - `fixed_pair_unavailable` / `fixed_pair_member_replaced`: a member of the
 *   configured fixed reviewer pair cannot be picked. When the picker already
 *   filled the slot with a normal fallback it is informational, not a block.
 * - `no_independent_reviewer`: every review favorite that passed the other
 *   gates is an author of this work (last implementer / orchestrator model),
 *   so no setting change (auto selection, review_fanout=1) can unblock it.
 * - `diverse_harness_shortfall`: `diverse=true` needs one eligible harness per
 *   requested reviewer and fewer exist.
 */

/** Machine codes of {@link buildReviewAvailabilityDiagnosis}. */
export const REVIEW_AVAILABILITY_CODES = Object.freeze({
  FIXED_PAIR_UNAVAILABLE: 'fixed_pair_unavailable',
  FIXED_PAIR_MEMBER_REPLACED: 'fixed_pair_member_replaced',
  NO_INDEPENDENT_REVIEWER: 'no_independent_reviewer',
  DIVERSE_HARNESS_SHORTFALL: 'diverse_harness_shortfall',
});

/** Filter reasons that mean "this model is an author / excluded by the caller". */
const AUTHOR_REASONS = new Set(['history-excluded', 'history-excluded-soft', 'caller-excluded']);

/**
 * @param {unknown} value
 * @returns {string}
 */
function text(value) {
  return String(value ?? '').trim();
}

/**
 * @param {{ harness?: unknown, model?: unknown }} row
 * @returns {string}
 */
function pairKey(row) {
  return `${text(row?.harness).toLowerCase()}/${text(row?.model)}`;
}

/**
 * @param {{
 *   picked: Record<string, any>,
 *   count?: number,
 *   diverse?: boolean,
 *   fixedPair?: { subject?: string, source?: string, members?: Array<{ harness: string, model: string }> } | null,
 * }} input
 * @returns {{ codes: string[], blocking: boolean, hint: string, details: Record<string, any> } | null}
 */
export function buildReviewAvailabilityDiagnosis(input) {
  const picked = input?.picked && typeof input.picked === 'object' ? input.picked : {};
  const rows = Array.isArray(picked.diagnosis?.rows) ? picked.diagnosis.rows : [];
  const picks = Array.isArray(picked.picks) ? picked.picks : (picked.pick ? [picked.pick] : []);
  const ok = picked.ok !== false;
  const count = Math.max(1, Math.floor(Number(input?.count)) || 1);
  const diverse = input?.diverse === true;
  /** @type {string[]} */
  const codes = [];
  /** @type {string[]} */
  const hints = [];
  /** @type {Record<string, any>} */
  const details = {};
  let blocking = false;

  const modelRows = rows.filter((row) => text(row?.model));
  const eligible = modelRows.filter((row) => row?.eligible === true);
  const eligibleHarnesses = [...new Set(eligible.map((row) => text(row.harness).toLowerCase()))];

  // Fixed pair: report each member that the picker could not honour, with the
  // validator's own reasons for that row.
  const members = Array.isArray(input?.fixedPair?.members) ? input.fixedPair.members : [];
  if (members.length > 0) {
    const pool = picked.rotation?.pool;
    const missingKeys = new Set(Array.isArray(pool?.missing)
      ? pool.missing.map((entry) => text(entry).replace(/^([^/]+)/, (h) => h.toLowerCase()))
      : []);
    const unavailable = members
      .filter((member) => (ok ? missingKeys.has(pairKey(member)) : true))
      .map((member) => {
        const row = modelRows.find((candidate) => pairKey(candidate) === pairKey(member));
        return {
          harness: text(member.harness),
          model: text(member.model),
          reasons: row ? (row.eligible ? ['not-selected'] : row.filter_reasons || []) : ['not-in-favorites'],
        };
      })
      .filter((member) => !(ok === false && member.reasons.length === 1 && member.reasons[0] === 'not-selected'));
    if (unavailable.length > 0) {
      const filled = ok && picks.length >= Math.min(count, members.length);
      const subject = text(input?.fixedPair?.subject) || 'code';
      const fromTodo = text(input?.fixedPair?.source) === 'todo';
      codes.push(filled ? REVIEW_AVAILABILITY_CODES.FIXED_PAIR_MEMBER_REPLACED : REVIEW_AVAILABILITY_CODES.FIXED_PAIR_UNAVAILABLE);
      details.fixed_pair = { subject, source: fromTodo ? 'todo' : 'workspace', unavailable };
      if (!filled) blocking = true;
      const where = fromTodo
        ? 'This pair comes from the todo\'s reviewer_pair override, which wins over the workspace policy: change or disable it on the todo (todo_update reviewer_pair); a workspace patch would not take effect.'
        : `On an explicit user instruction, deleg_settings_set reviewer_policy.${subject}.selection=auto lets model_pick choose another independent reviewer; otherwise make the member available again (Settings → Harness favorites, lockout reset).`;
      hints.push(filled
        ? `A fixed-pair member is unavailable (${unavailable.map((m) => `${m.harness}/${m.model}`).join(', ')}); the picker filled the slot with a normal pick. ${where}`
        : `The fixed reviewer pair cannot be honoured (${unavailable.map((m) => `${m.harness}/${m.model}: ${m.reasons.join('+') || 'unavailable'}`).join('; ')}). ${where}`);
    }
  }

  // Authors only: every model that otherwise passes the gates is excluded as an
  // author (or by the caller). Selection mode and fanout cannot change that.
  if (!ok && eligible.length === 0) {
    const authorOnly = modelRows.filter((row) => {
      const reasons = Array.isArray(row?.filter_reasons) ? row.filter_reasons : [];
      return reasons.length > 0 && reasons.every((reason) => AUTHOR_REASONS.has(reason));
    });
    if (authorOnly.length > 0) {
      codes.push(REVIEW_AVAILABILITY_CODES.NO_INDEPENDENT_REVIEWER);
      blocking = true;
      details.authors = authorOnly.map((row) => ({ harness: text(row.harness), model: text(row.model), reasons: row.filter_reasons }));
      hints.push('Every available review favorite is an author of this work (implementer or orchestrator model) or caller-excluded, so no independent reviewer exists. Switching to auto selection or review_fanout=1 does not help: add or re-enable a different model (another base model on the same harness is enough) in Settings → Harness favorites.');
    }
  }

  // Diverse fanout: one eligible harness per requested reviewer.
  if (diverse && count > 1 && picks.length < count && eligibleHarnesses.length < count) {
    codes.push(REVIEW_AVAILABILITY_CODES.DIVERSE_HARNESS_SHORTFALL);
    details.diverse = { requested: count, eligible_harnesses: eligibleHarnesses, picked: picks.length };
    if (picks.length === 0) blocking = true;
    hints.push(`diverse=true needs ${count} different eligible harnesses; only ${eligibleHarnesses.length} (${eligibleHarnesses.join(', ') || 'none'}) passed the gates. One harness with an independent model is enough for a single reviewer: use count=1 (on an explicit user instruction, deleg_settings_set review_fanout=1), or enable another harness.`);
  }

  if (codes.length === 0) return null;
  return { codes, blocking, hint: hints.join(' '), details };
}
