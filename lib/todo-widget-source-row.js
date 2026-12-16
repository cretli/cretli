/**
 * Source-row projection of the chat todo widget, shared by both `TodoRepository` backends.
 *
 * The widget slims every row at the end (`slimWidgetTodoRow` in lib/chat-widgets/cross-workspace.js), but
 * the closure it reads (target, ancestors, subtree) must not carry the heavy fields up to that point either:
 * `getDetail(ws, id, { project: 'widget' })` applies this projection where the rows are read (in the
 * storage worker on SQLite, before the rows cross to the main thread), so `changelog`, `leafMaterial`,
 * `activity`, `execution`, full bodies and full plans are never cloned, transported or held.
 *
 * The projection keeps exactly what the widget read model needs: the slimmed fields, `review` (the review
 * read model and the container aggregate read only `review`, `id`, `parentId` and `status`), the
 * integration state and the feedback-root marker. Slimming a projected row gives the same widget row as
 * slimming the full one.
 *
 * Pure (no I/O); the storage worker imports it.
 */
import { FEEDBACK_ROOT_MARKER } from './feedback-marker.js';

/** Widget plan preview length (the widget never shows more of a plan). */
export const TODO_WIDGET_PLAN_PREVIEW_CHARS = 80;

/** Projection names accepted by `getDetail({ project })`. */
export const TODO_DETAIL_PROJECTIONS = Object.freeze(['widget']);

/**
 * Validated `getDetail` projection name ('' = full items); an unknown name is a VALIDATION error on both
 * backends.
 * @param {unknown} value
 */
export function todoDetailProjection(value) {
  const name = value == null ? '' : String(value).trim();
  if (name && !TODO_DETAIL_PROJECTIONS.includes(name)) {
    const err = /** @type {Error & { code: string }} */ (new Error(`Unknown detail projection: ${name}`));
    err.code = 'VALIDATION';
    throw err;
  }
  return name;
}

/** Fields copied as-is (all small or already bounded). */
const WIDGET_FIELDS = [
  'id', 'parentId', 'siblingIndex', 'title', 'status', 'priority', 'updatedAt', 'review', 'reviewSummary',
  'track', 'planning', 'checking', 'planner', 'feedbackOrigin', 'sourceTodoId', 'integrationSummary', 'orchestratorChatId', 'chatId', 'activeStart',
];

/**
 * Item fields the widget projection reads from storage; the row backend skips every other blob kind.
 * `body` is only needed to detect a feedback root, which is always a root row.
 *
 * @param {boolean} isRoot
 */
export function todoWidgetSourceFields(isRoot) {
  return isRoot ? ['plan', 'review', 'integration', 'body'] : ['plan', 'review', 'integration'];
}

/**
 * @param {Record<string, any>} item full (or blob-restricted) item
 * @returns {Record<string, any>}
 */
export function toTodoWidgetSourceRow(item) {
  /** @type {Record<string, any>} */
  const out = {};
  if (!item || typeof item !== 'object') return out;
  for (const key of WIDGET_FIELDS) if (item[key] !== undefined) out[key] = item[key];
  const plan = item.plan && typeof item.plan === 'object' ? item.plan : null;
  if (plan) {
    const markdown = typeof plan.markdown === 'string' ? plan.markdown.slice(0, TODO_WIDGET_PLAN_PREVIEW_CHARS) : '';
    out.plan = {
      ...(markdown ? { markdown } : {}),
      ...(plan.approvedAt ? { approvedAt: plan.approvedAt } : {}),
    };
  }
  if (typeof item.body === 'string' && item.body.startsWith(FEEDBACK_ROOT_MARKER)) out.body = FEEDBACK_ROOT_MARKER;
  const integrationState = item.integration && typeof item.integration === 'object' ? item.integration.state : undefined;
  if (integrationState !== undefined) out.integration = { state: integrationState };
  return out;
}
