import { buildTodoChildrenIndex, collectTodoSubtreeLeafIds } from '../../../lib/todo-tree.js';

/** Why an open leaf needs a person, or an empty string. */
export function todoProblem(row) {
  if (row.status === 'done' || row.status === 'deferred') return '';
  if (String(row.blockedReason || '').trim()) return 'blocked';
  if (row.scopeRequest?.files?.length) return 'scope';
  return row.review?.code?.state === 'failed' ? 'review' : '';
}

function leafState(row) {
  if (row.status === 'done' || row.status === 'deferred') return row.status;
  if (todoProblem(row)) return 'attention';
  return row.status === 'doing' ? 'doing' : 'pending';
}

/** A stage is as urgent as its most urgent leaf. */
function stageState(states) {
  for (const state of ['attention', 'doing']) if (states.includes(state)) return state;
  const active = states.filter(state => state !== 'deferred');
  if (!active.length) return 'deferred';
  return active.every(state => state === 'done') ? 'done' : 'pending';
}

/**
 * Work left and done under one todo. Each leaf counts once, independently of
 * review and integration; `nodes` keeps the plan order and the stages.
 *
 * @param {Record<string, any>[]} items
 * @param {string} rootId
 * @param {(row: Record<string, any>) => string} [getActivity] 'active' | 'waiting' | '' for a running leaf
 */
export function buildTodoProgress(items, rootId, getActivity = () => '') {
  const ids = collectTodoSubtreeLeafIds(items, rootId);
  if (!ids.length) return null;
  const byId = new Map(items.map(item => [String(item.id), item]));
  const children = buildTodoChildrenIndex(items);
  const order = new Map(ids.map((id, index) => [id, index]));
  const groups = { attention: [], doing: [], pending: [], deferred: [], done: [] };
  const states = ids.map((id) => {
    const row = byId.get(id);
    const state = leafState(row);
    groups[state].push(row);
    return state;
  });

  const seen = new Set([String(rootId)]);
  const build = (parentId) => {
    const nodes = [];
    for (const child of children.get(parentId) || []) {
      const id = String(child.id);
      if (seen.has(id)) continue;
      seen.add(id);
      const row = byId.get(id);
      const at = order.get(id);
      if (at !== undefined) {
        const state = states[at];
        nodes.push({ row, state, first: at, leaves: [state], nodes: [], activity: state === 'doing' ? getActivity(row) : '' });
        continue;
      }
      const nested = build(id);
      if (!nested.length) continue;
      const leaves = nested.flatMap(node => node.leaves);
      nodes.push({ row, state: stageState(leaves), first: nested[0].first, leaves, nodes: nested, activity: '' });
    }
    // Leaf ids already follow sibling order, so the first leaf positions a stage.
    return nodes.sort((a, b) => a.first - b.first);
  };

  const done = groups.done.length;
  return {
    groups, states, done, total: ids.length,
    remaining: ids.length - done - groups.deferred.length,
    nodes: build(String(rootId)),
  };
}
