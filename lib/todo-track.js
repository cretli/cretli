/** Pure track policy shared by server and browser. */
import { isFeedbackDerivedTodo } from './feedback-marker.js';

export const TODO_TRACKS = Object.freeze(['quick', 'standard', 'sensitive']);

export function validateTodoTrack(value) {
  return TODO_TRACKS.includes(value) ? '' : 'track must be quick, standard or sensitive';
}

/** Missing fields inherit; a root without a track defaults to standard. */
export function resolveTodoTrack(items, todo) {
  return resolveIndexedTrack(new Map((items || []).map((row) => [row.id, row])), todo);
}

function resolveIndexedTrack(index, todo) {
  if (isFeedbackDerivedTodo(index, todo)) return 'sensitive';
  let rank = -1;
  const seen = new Set();
  let node = todo;
  while (node && !seen.has(node.id)) {
    seen.add(node.id);
    const ownRank = TODO_TRACKS.indexOf(node.track);
    const parent = index.get(node.parentId);
    rank = Math.max(rank, ownRank, !parent && ownRank < 0 ? 1 : -1);
    node = parent;
  }
  return TODO_TRACKS[rank < 0 ? 1 : rank];
}

/** Check every affected descendant so moving a container cannot weaken its leaves. */
export function assertNoTodoTrackDowngrade(before, after) {
  const previous = new Map(before.map((row) => [row.id, row]));
  const next = new Map(after.map((row) => [row.id, row]));
  for (const row of after) {
    const old = previous.get(row.id);
    if (old && TODO_TRACKS.indexOf(resolveIndexedTrack(next, row)) < TODO_TRACKS.indexOf(resolveIndexedTrack(previous, old))) {
      throw Object.assign(new Error('Only a human may lower the effective todo track'), { code: 'track_downgrade_human_only' });
    }
  }
}
