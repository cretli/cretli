/**
 * Pure view-model helpers for the Todo preview sheet (`cr-todo-preview-sheet.js`).
 * Kept DOM-free so tree stepper construction and standalone lifecycle stages can be
 * unit-tested directly under Node.
 */

const LIFECYCLE_STAGES = /** @type {const} */ (['idea', 'ready', 'doing', 'done']);

/** @param {unknown} value */
function str(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {Record<string, any>} row */
function siblingOrder(row) {
  const n = Number(row?.siblingIndex ?? row?.sibling_index);
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
}

/** @param {Record<string, any>} row */
function parentOf(row) {
  return str(row?.parentId) || str(row?.parent_id);
}

/** @param {Record<string, any>} row */
function isBlocked(row) {
  return Boolean(str(row?.blockedReason) || row?.pendingDecision || row?.pending_decision);
}

/**
 * Derives the top progress stepper for the Todo preview sheet:
 * - When the todo has children, shows its children as clickable step dots (with the parent itself active).
 * - When the todo has a parent (and siblings), shows all siblings in `siblingIndex` order with the
 *   current todo highlighted and the parent in the breadcrumb.
 * - Otherwise (standalone task), shows the 4-stage lifecycle track (`idea -> ready -> doing -> done`).
 *
 * @param {Array<Record<string, any>> | null | undefined} items
 * @param {string} currentId
 */
export function buildTodoStepperModel(items, currentId) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  const byId = new Map(list.map((row) => [str(row.id), row]));
  const current = byId.get(str(currentId)) || null;
  if (!current) return { mode: 'none', steps: [], parent: null, parallel: false, activeIndex: -1 };

  const currentKey = str(current.id);
  const children = list
    .filter((row) => parentOf(row) === currentKey)
    .sort((a, b) => siblingOrder(a) - siblingOrder(b) || str(a.id).localeCompare(str(b.id)));

  if (children.length > 0) {
    return {
      mode: 'steps',
      viewingParent: true,
      parent: { id: currentKey, title: str(current.title), status: str(current.status) || 'idea' },
      parallel: str(current.runMode || current.run_mode) === 'parallel',
      activeIndex: -1,
      steps: children.map((row, index) => ({
        id: str(row.id),
        title: str(row.title),
        status: str(row.status) || 'idea',
        blocked: isBlocked(row),
        active: false,
        index,
      })),
    };
  }

  const pId = parentOf(current);
  const parent = pId ? byId.get(pId) || null : null;
  if (pId) {
    const siblings = list
      .filter((row) => parentOf(row) === pId)
      .sort((a, b) => siblingOrder(a) - siblingOrder(b) || str(a.id).localeCompare(str(b.id)));
    if (siblings.length > 0) {
      const activeIndex = siblings.findIndex((row) => str(row.id) === currentKey);
      return {
        mode: 'steps',
        viewingParent: false,
        parent: parent
          ? { id: str(parent.id), title: str(parent.title), status: str(parent.status) || 'idea' }
          : { id: pId, title: '', status: '' },
        parallel: str(parent?.runMode || parent?.run_mode) === 'parallel',
        activeIndex,
        steps: siblings.map((row, index) => ({
          id: str(row.id),
          title: str(row.title),
          status: str(row.status) || 'idea',
          blocked: isBlocked(row),
          active: str(row.id) === currentKey,
          index,
        })),
      };
    }
  }

  const status = str(current.status) || 'idea';
  const deferred = status === 'deferred';
  const activeStageIndex = LIFECYCLE_STAGES.indexOf(/** @type {any} */ (status));
  return {
    mode: 'lifecycle',
    viewingParent: false,
    parent: null,
    parallel: false,
    deferred,
    blocked: isBlocked(current),
    activeIndex: activeStageIndex,
    steps: LIFECYCLE_STAGES.map((stage, index) => ({
      id: stage,
      status: stage,
      active: !deferred && index === activeStageIndex,
      completed: !deferred && activeStageIndex > index,
      index,
    })),
  };
}
