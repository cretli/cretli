/**
 * DOM-free model of the widget security settings card (allowlist rows and toggling), kept apart
 * from the Lit element so it can be unit-tested in plain Node.
 */

/**
 * Allowlist rows: every configured MCP server plus allowlisted ids that are no longer configured
 * (so they can still be removed).
 * @param {Array<{ id?: string, name?: string }>} servers
 * @param {string[]} allowlist
 * @returns {Array<{ id: string, name: string, allowed: boolean, missing: boolean }>}
 */
export function allowlistRows(servers, allowlist) {
  const allowed = new Set(Array.isArray(allowlist) ? allowlist : []);
  /** @type {Array<{ id: string, name: string, allowed: boolean, missing: boolean }>} */
  const rows = [];
  const seen = new Set();
  for (const server of Array.isArray(servers) ? servers : []) {
    const id = typeof server?.id === 'string' ? server.id : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    rows.push({ id, name: typeof server.name === 'string' && server.name ? server.name : id, allowed: allowed.has(id), missing: false });
  }
  for (const id of allowed) {
    if (!seen.has(id)) rows.push({ id, name: id, allowed: true, missing: true });
  }
  return rows;
}

/**
 * Next allowlist after toggling one server.
 * @param {string[]} allowlist
 * @param {string} id
 * @param {boolean} allowed
 */
export function toggleAllowlist(allowlist, id, allowed) {
  const next = (Array.isArray(allowlist) ? allowlist : []).filter((entry) => entry !== id);
  if (allowed) next.push(id);
  return next;
}
