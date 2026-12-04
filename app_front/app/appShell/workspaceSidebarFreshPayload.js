/**
 * Lost-update guard for the workspace sidebar overlay. PATCH `workspaceSidebarConfig`
 * replaces the whole map, so a Settings tab that rendered long ago must not resend its
 * stale copy of every workspace (that wiped colours/icons set on another device).
 * Only keys edited in this tab come from the draft; the rest come from fresh server state.
 */

/** @param {unknown} entry */
export function snapshotDraftEntry(entry) {
  return JSON.stringify(entry ?? null);
}

/**
 * @param {Record<string, any>} draft
 * @param {Record<string, string>} baseline serialized entries as last rendered/saved
 * @returns {string[]}
 */
export function listDirtyDraftKeys(draft, baseline) {
  return Object.keys(draft).filter((key) => snapshotDraftEntry(draft[key]) !== baseline[key]);
}

/**
 * @param {{
 *   freshConfig: Record<string, any> | null | undefined,
 *   draftPayload: Record<string, any>,
 *   dirtyKeys: string[],
 *   normalizeKey?: (key: string) => string,
 * }} input
 * @returns {Record<string, any>}
 */
export function mergeFreshSidebarPayload({ freshConfig, draftPayload, dirtyKeys, normalizeKey = (k) => k }) {
  if (!freshConfig || typeof freshConfig !== 'object') return draftPayload;
  const payload = { ...freshConfig };
  for (const key of dirtyKeys) {
    const normalized = normalizeKey(key);
    // A dirty key missing from the draft payload was cleared or removed in this tab.
    if (draftPayload[normalized]) payload[normalized] = draftPayload[normalized];
    else delete payload[normalized];
  }
  return payload;
}
