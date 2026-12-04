import { getWorkspaceWatcher, mutateWorkspaceWatcherRow } from './workspace-watchers-persist.js';
import { operationDigest } from './todo-operation.js';

/** Snapshot each slot independently, so unrelated todo requests do not fence one another. */
export function captureWatcherEffects(dataDir, workspaceFolder, slots) {
  const row = getWorkspaceWatcher(workspaceFolder, { dataDir });
  return slots.map(([field, key]) => ({ field, key,
    generation: row?.effectGenerations?.[`${field}:${key}`] || '',
    digest: operationDigest(key ? row?.[field]?.[key] ?? null : row?.[field] ?? null),
  }));
}

/** Removal is an idempotent completion phase, conditional on the original slot generation. */
export function completeWatcherEffects(dataDir, workspaceFolder, effects) {
  const result = mutateWorkspaceWatcherRow(workspaceFolder, ({ row }) => {
    const patch = {};
    for (const effect of effects) {
      const { field, key, generation, digest } = effect;
      const current = key ? row[field]?.[key] ?? null : row[field] ?? null;
      if ((row.effectGenerations?.[`${field}:${key}`] || '') !== generation || operationDigest(current) !== digest) continue;
      if (current === null) continue;
      if (key) {
        patch[field] ||= { ...row[field] };
        delete patch[field][key];
      } else patch[field] = null;
    }
    return Object.keys(patch).length ? patch : false;
  }, { dataDir, createIfMissing: false });
  if (!result.ok && !['skipped', 'no_row'].includes(result.reason)) throw new Error(`Watcher completion failed: ${result.reason}`);
}
