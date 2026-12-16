/** Module shortcuts are a user view preference, scoped to one workspace. */
export const MODULE_VIEW_PREFS_KEY = 'cretli-module-view-v1';

export function normalizeModuleViewPrefs(value, modules = []) {
  const ids = new Set(modules.map((module) => module.id));
  const list = (items) => [...new Set((Array.isArray(items) ? items : []).filter((id) => typeof id === 'string' && ids.has(id)))];
  return {
    mode: value?.mode === 'pinned' || value?.mode === 'selected' ? value.mode : 'all',
    pinned: list(value?.pinned),
    selected: list(value?.selected),
  };
}

export function visibleModuleShortcuts(modules, prefs) {
  const list = Array.isArray(modules) ? modules : [];
  const clean = normalizeModuleViewPrefs(prefs, list);
  if (clean.mode === 'all') return list;
  const visible = new Set(clean.mode === 'pinned' ? clean.pinned : clean.selected);
  return list.filter((module) => visible.has(module.id));
}

export function readModuleViewPrefs(storage, workspaceId, modules) {
  if (!workspaceId) return normalizeModuleViewPrefs(null, modules);
  try {
    const all = JSON.parse(storage.getItem(MODULE_VIEW_PREFS_KEY) || '{}');
    return normalizeModuleViewPrefs(all?.[workspaceId], modules);
  } catch { return normalizeModuleViewPrefs(null, modules); }
}

export function writeModuleViewPrefs(storage, workspaceId, prefs, modules) {
  if (!workspaceId) return;
  let all = {};
  try { all = JSON.parse(storage.getItem(MODULE_VIEW_PREFS_KEY) || '{}') || {}; } catch { /* Invalid old preferences are discarded. */ }
  all[workspaceId] = normalizeModuleViewPrefs(prefs, modules);
  storage.setItem(MODULE_VIEW_PREFS_KEY, JSON.stringify(all));
}
