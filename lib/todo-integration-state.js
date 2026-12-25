/**
 * TODO integration state vocabulary (contract §8.1, O2).
 *
 * A worktree-backed leaf that passed review keeps `status = doing` and carries
 * `integration.state = ready` until a human confirms or rejects the result.
 * The state is stored on the todo (not derived from the worktree registry) so
 * the ready-leaf selection and the recovery classifier can read it without
 * touching the Git registry. `docs/todo-worktree-contract.md` §8.1/§8.13
 * documents the representation chosen by this leaf.
 *
 * This module stays dependency-free: both the pure todo tree helpers and the
 * persistence normalizer import it, so it must not import either of them.
 */

/** Upper bound of per-repository proofs (`proofs[]`) in one confirmation. */
export const TODO_INTEGRATION_MAX_REPO_PROOFS = 8;

/** Integration states a stored todo integration object may carry. */
export const TODO_INTEGRATION_STATES = Object.freeze(['ready', 'integrated', 'rejected']);

/** @type {Set<string>} */
const TODO_INTEGRATION_STATE_SET = new Set(TODO_INTEGRATION_STATES);

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isTodoIntegrationState(value) {
  return TODO_INTEGRATION_STATE_SET.has(String(value ?? '').trim());
}

/**
 * True when the leaf passed review in a worktree and is waiting for a human to
 * integrate it. Such a todo stays `doing`; it must never be picked by the
 * watcher or auto-released by recovery.
 *
 * @param {any | null | undefined} todo
 * @returns {boolean}
 */
export function isTodoAwaitingIntegration(todo) {
  return String(todo?.integration?.state ?? '').trim() === 'ready';
}

/**
 * True when the todo's integration was closed as "no code changes" and that
 * confirmation still matches the todo material. The read summary then reports
 * `state: unconfirmed` (no commit proof) with `detail: no_code_changes`, which
 * the UI must show as a finished integration, not as pending work.
 *
 * @param {any | null | undefined} todo front item carrying `integrationSummary`
 * @returns {boolean}
 */
export function isTodoNoCodeIntegrated(todo) {
  return String(todo?.integrationSummary?.detail ?? '').trim() === 'no_code_changes';
}

/**
 * True when an integration-ready result cannot honestly be presented as ready
 * to integrate because the current code-review round failed.
 *
 * @param {any | null | undefined} todo
 * @returns {boolean}
 */
export function isTodoIntegrationBlockedByReview(todo) {
  return isTodoAwaitingIntegration(todo)
    && String(todo?.review?.code?.state ?? '').trim() === 'failed';
}

/** Next step of an awaiting-integration todo, in the order they must happen. */
export const TODO_INTEGRATION_NEXT_ACTIONS = Object.freeze(['merge_running', 'fix', 'review', 'smart_merge', 'confirm', 'apply_or_confirm']);

/**
 * The single next step for a todo whose result awaits integration, or '' when
 * it does not await integration. Review comes before merging: integrating
 * unreviewed (or failed) code only to reject it later wastes the merge.
 *
 * @param {any | null | undefined} todo
 * @returns {'' | 'merge_running' | 'fix' | 'review' | 'smart_merge' | 'confirm' | 'apply_or_confirm'}
 */
export function resolveTodoIntegrationNextAction(todo) {
  if (!isTodoAwaitingIntegration(todo)) return '';
  const reason = String(todo?.integration?.reason ?? '').trim();
  if (reason === 'smart_merge_running') return 'merge_running';
  const review = String(todo?.review?.code?.state ?? '').trim();
  if (review === 'failed') return 'fix';
  // A tree root carries no review of its own; its result is derived from leaf reviews.
  const derived = Boolean(todo?.review?.derivedFrom || todo?.integration?.reviewDerivedFrom);
  if (!derived && review && review !== 'passed' && review !== 'manual') return 'review';
  if (String(todo?.integration?.appliedAt ?? '').trim()) return 'confirm';
  if (reason.startsWith('integration_conflict') || reason.startsWith('patch_invalid')) return 'smart_merge';
  return 'apply_or_confirm';
}

/**
 * Match one derived integration summary (`integrationSummary` on todo reads)
 * against an integration filter. Shared by `todo_list`, the todo repository and
 * the Todo panel so the three never drift apart:
 *
 * - a no-code result is settled even though its state stays `unconfirmed`, so
 *   it only matches `no_code_changes`;
 * - a container (a summary carrying `aggregate`) never matches `unconfirmed`
 *   on its own: its state follows its children, which are listed themselves
 *   (the panel still shows it as the ancestor of a matching child).
 *
 * @param {Record<string, any> | null | undefined} summary
 * @param {string} filter
 * @returns {boolean}
 */
export function todoIntegrationSummaryMatchesFilter(summary, filter) {
  if (!filter) return true;
  const state = String(summary?.state ?? '').trim() || 'unconfirmed';
  const detail = String(summary?.detail ?? '').trim();
  if (detail === 'no_code_changes') return filter === detail;
  if (filter === 'unconfirmed' && state === 'unconfirmed' && summary?.aggregate) return false;
  return state === filter || detail === filter;
}

/**
 * True when integration was decided (confirmed or rejected). A rejected leaf is
 * back in the ready pool; an integrated one is done.
 *
 * @param {any | null | undefined} todo
 * @returns {boolean}
 */
export function isTodoIntegrationSettled(todo) {
  const state = String(todo?.integration?.state ?? '').trim();
  return state === 'integrated' || state === 'rejected';
}
