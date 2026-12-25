/**
 * In-memory MCP config/connection status. Restarts at unknown until confirmed.
 * Diagnostic tests do not mark a chat as connected.
 */

/** @typedef {'applied' | 'pending' | 'unsupported' | 'error' | 'stale'} McpConfigState */
/** @typedef {'unknown' | 'connecting' | 'connected' | 'disconnected' | 'error' | 'tested'} McpConnectionState */

/**
 * @typedef {{
 *   serverId: string,
 *   harness: string,
 *   sessionId: string,
 *   workspaceKey: string,
 *   configState: McpConfigState,
 *   connectionState: McpConnectionState,
 *   desiredRevision: number,
 *   appliedRevision: number,
 *   checkedAt: string,
 *   error: string,
 *   tools: Record<string, any>[],
 *   toolsFetchedAt: string,
 *   source: 'session' | 'diagnostic',
 * }} McpStatusEntry
 */

/** @type {Map<string, McpStatusEntry>} */
const statuses = new Map();

/** @type {Map<string, { tools: Record<string, any>[], fetchedAt: string, catalogKey: string, serverId: string }>} */
const toolCatalogs = new Map();

/**
 * Shared catalog cache: owned by a server config (serverId + fingerprint), not by
 * a session or workspace, so listing tools never has to spawn a process that
 * another session already paid for.
 *
 * @type {Map<string, { tools: Record<string, any>[], fetchedAt: string, expiresAt: number, serverId: string, fingerprint: string }>}
 */
const sharedCatalogs = new Map();

/**
 * Failed catalog fetches per server config. Without them every tool listing of every
 * chat starts a broken server again and waits for it to fail.
 *
 * @type {Map<string, { serverId: string, error: string, failures: number, retryAt: number }>}
 */
const catalogFailures = new Map();
const CATALOG_RETRY_BASE_MS = 60 * 1000;
const CATALOG_RETRY_MAX_MS = 10 * 60 * 1000;

/** TTL of a shared catalog entry; env next to CRETLI_MCP_IDLE_TTL_MS (default 1 h). */
export function mcpCatalogTtlMs() {
  const raw = Number(process.env.CRETLI_MCP_CATALOG_TTL_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 60 * 60 * 1000;
}

/**
 * @param {unknown} serverId
 * @param {unknown} fingerprint
 * @returns {string}
 */
export function mcpSharedCatalogKey(serverId, fingerprint) {
  return `${String(serverId || '').trim()}\0${String(fingerprint || '')}`;
}

/**
 * @param {string} serverId
 * @param {string} fingerprint
 * @param {Record<string, any>[]} tools
 */
export function rememberSharedMcpToolCatalog(serverId, fingerprint, tools) {
  const id = String(serverId || '').trim();
  if (!id || !fingerprint) return;
  catalogFailures.delete(mcpSharedCatalogKey(id, fingerprint));
  sharedCatalogs.set(mcpSharedCatalogKey(id, fingerprint), {
    tools: Array.isArray(tools) ? tools : [],
    fetchedAt: new Date().toISOString(),
    expiresAt: Date.now() + mcpCatalogTtlMs(),
    serverId: id,
    fingerprint: String(fingerprint),
  });
}

/**
 * @param {string} serverId
 * @param {string} fingerprint
 * @param {number} [now]
 * @returns {{ tools: Record<string, any>[], fetchedAt: string } | null} null when unknown or expired
 */
export function getSharedMcpToolCatalog(serverId, fingerprint, now = Date.now()) {
  const key = mcpSharedCatalogKey(serverId, fingerprint);
  const entry = sharedCatalogs.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    sharedCatalogs.delete(key);
    return null;
  }
  return { tools: entry.tools, fetchedAt: entry.fetchedAt };
}

/**
 * Record a failed catalog fetch. The pause before the next attempt starts at one
 * minute and doubles up to ten.
 *
 * @param {string} serverId
 * @param {string} fingerprint
 * @param {unknown} error
 * @param {number} [now]
 */
export function rememberMcpCatalogFailure(serverId, fingerprint, error, now = Date.now()) {
  const id = String(serverId || '').trim();
  if (!id || !fingerprint) return;
  const key = mcpSharedCatalogKey(id, fingerprint);
  const failures = (catalogFailures.get(key)?.failures || 0) + 1;
  catalogFailures.set(key, {
    serverId: id,
    error: sanitizeMcpError(/** @type {any} */ (error)?.message || error),
    failures,
    retryAt: now + Math.min(CATALOG_RETRY_MAX_MS, CATALOG_RETRY_BASE_MS * 2 ** Math.min(failures - 1, 10)),
  });
}

/**
 * @param {string} serverId
 * @param {string} fingerprint
 * @param {number} [now]
 * @returns {string} the last error while the server is in its retry pause, else ''
 */
export function readMcpCatalogFailure(serverId, fingerprint, now = Date.now()) {
  const row = catalogFailures.get(mcpSharedCatalogKey(serverId, fingerprint));
  return row && row.retryAt > now ? row.error || 'MCP server unavailable' : '';
}

/** The last error of a server that has not connected since, also after its retry pause ended. */
export function lastMcpCatalogError(serverId, fingerprint) {
  return catalogFailures.get(mcpSharedCatalogKey(serverId, fingerprint))?.error || '';
}

/** Let the next listing try this server again (config change, refresh, or a successful connection). */
export function forgetMcpCatalogFailures(serverId) {
  const id = String(serverId || '').trim();
  for (const [key, row] of catalogFailures) if (row.serverId === id) catalogFailures.delete(key);
}

/**
 * @param {{ serverId?: unknown, harness?: unknown, sessionId?: unknown, workspaceKey?: unknown, source?: unknown }} parts
 * @returns {string}
 */
export function mcpStatusKey(parts) {
  return [
    String(parts.serverId || ''),
    String(parts.harness || ''),
    String(parts.sessionId || ''),
    String(parts.workspaceKey || ''),
    String(parts.source || 'session'),
  ].join('\0');
}

/**
 * @param {Partial<McpStatusEntry> & { serverId: string }} entry
 * @returns {McpStatusEntry}
 */
export function upsertMcpStatus(entry) {
  const source = entry.source === 'diagnostic' ? 'diagnostic' : 'session';
  const key = mcpStatusKey({ ...entry, source });
  const previous = statuses.get(key);
  /** @type {McpStatusEntry} */
  const next = {
    serverId: entry.serverId,
    harness: String(entry.harness || previous?.harness || ''),
    sessionId: String(entry.sessionId || previous?.sessionId || ''),
    workspaceKey: String(entry.workspaceKey || previous?.workspaceKey || ''),
    configState: entry.configState || previous?.configState || 'pending',
    connectionState: entry.connectionState || previous?.connectionState || 'unknown',
    desiredRevision: Number.isFinite(entry.desiredRevision)
      ? Number(entry.desiredRevision)
      : (previous?.desiredRevision || 0),
    appliedRevision: Number.isFinite(entry.appliedRevision)
      ? Number(entry.appliedRevision)
      : (previous?.appliedRevision || 0),
    checkedAt: entry.checkedAt || new Date().toISOString(),
    error: typeof entry.error === 'string' ? sanitizeMcpError(entry.error) : (previous?.error || ''),
    tools: Array.isArray(entry.tools) ? entry.tools : (previous?.tools || []),
    toolsFetchedAt: entry.toolsFetchedAt || previous?.toolsFetchedAt || '',
    source,
  };
  statuses.set(key, next);
  return next;
}

/**
 * @param {string} serverId
 * @param {Record<string, any>[]} tools
 * @param {{ catalogKey?: string, diagnostic?: boolean }} [options]
 */
export function rememberMcpToolCatalog(serverId, tools, options = {}) {
  const id = String(serverId || '').trim();
  if (!id) return;
  const catalog = Array.isArray(tools) ? tools : [];
  const catalogKey = String(options.catalogKey || id);
  toolCatalogs.set(catalogKey, { tools: catalog, fetchedAt: new Date().toISOString(), catalogKey, serverId: id });
  if (!options.diagnostic) {
    toolCatalogs.set(id, { tools: catalog, fetchedAt: new Date().toISOString(), catalogKey, serverId: id });
  }
}

/**
 * @param {string} serverId
 * @returns {{ tools: Record<string, any>[], fetchedAt: string }}
 */
export function getMcpToolCatalog(serverId) {
  return toolCatalogs.get(String(serverId || '').trim()) || { tools: [], fetchedAt: '' };
}

/**
 * @param {string} catalogKey
 */
export function getMcpToolCatalogByKey(catalogKey) {
  return toolCatalogs.get(String(catalogKey || '').trim()) || { tools: [], fetchedAt: '' };
}

/**
 * Drop every cached tool catalog of one server, for all isolation keys, so the
 * next listing fetches a fresh list. Returns the removed catalogs (the server's
 * previous tool list, for change detection).
 *
 * @param {string} serverId
 * @returns {Record<string, any>[][]}
 */
export function clearMcpToolCatalogsForServer(serverId) {
  const id = String(serverId || '').trim();
  /** @type {Record<string, any>[][]} */
  const removed = [];
  if (!id) return removed;
  forgetMcpCatalogFailures(id);
  for (const [key, entry] of [...toolCatalogs.entries()]) {
    if (entry.serverId !== id && key !== id) continue;
    toolCatalogs.delete(key);
    removed.push(entry.tools);
  }
  for (const [key, entry] of [...sharedCatalogs.entries()]) {
    if (entry.serverId !== id) continue;
    sharedCatalogs.delete(key);
    removed.push(entry.tools);
  }
  return removed;
}

/**
 * @param {{ harness?: unknown, sessionId?: unknown, workspaceKey?: unknown, serverId?: unknown }} filter
 * @returns {McpStatusEntry[]}
 */
export function listMcpStatuses(filter = {}) {
  const harness = String(filter.harness || '').trim();
  const sessionId = String(filter.sessionId || '').trim();
  const workspaceKey = String(filter.workspaceKey || '').trim();
  const serverId = String(filter.serverId || '').trim();
  return [...statuses.values()].filter((entry) => {
    if (serverId && entry.serverId !== serverId) return false;
    if (harness && entry.harness !== harness) return false;
    if (sessionId && entry.sessionId !== sessionId) return false;
    if (workspaceKey && entry.workspaceKey !== workspaceKey) return false;
    return true;
  });
}

/**
 * Connection keys start with the session id and a NUL delimiter. Keep the
 * server-level alias and fingerprint cache available to other sessions.
 * @param {string} sessionId
 */
export function clearMcpSessionCache(sessionId) {
  if (!sessionId) return;
  const prefix = sessionId + '\0';
  for (const key of toolCatalogs.keys()) {
    if (key.startsWith(prefix)) toolCatalogs.delete(key);
  }
  clearMcpStatuses({ sessionId });
}

/**
 * @param {{ serverId?: string, sessionId?: string }} filter
 */
export function clearMcpStatuses(filter = {}) {
  const serverId = String(filter.serverId || '').trim();
  const sessionId = String(filter.sessionId || '').trim();
  for (const [key, entry] of statuses) {
    if (serverId && entry.serverId !== serverId) continue;
    if (sessionId && entry.sessionId !== sessionId) continue;
    if (!serverId && !sessionId) {
      statuses.delete(key);
      continue;
    }
    statuses.delete(key);
  }
}

/**
 * @param {string} serverId
 */
export function markMcpServerStatusesStale(serverId) {
  const id = String(serverId || '').trim();
  if (!id) return;
  for (const entry of statuses.values()) {
    if (entry.serverId !== id) continue;
    if (entry.source === 'diagnostic') continue;
    entry.configState = 'stale';
    entry.connectionState = 'disconnected';
  }
}

/**
 * @param {unknown} message
 * @returns {string}
 */
export function sanitizeMcpError(message) {
  return String(message || '')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer ***')
    .replace(/password[=:]\s*\S+/gi, 'password=***')
    .replace(/CRETLI_MCP_TOKEN[=:]\s*\S+/gi, 'CRETLI_MCP_TOKEN=***')
    .replace(/MCP_TOKEN[=:]\s*\S+/gi, 'MCP_TOKEN=***')
    .slice(0, 500);
}

export function resetMcpStatusForTests() {
  statuses.clear();
  toolCatalogs.clear();
  sharedCatalogs.clear();
  catalogFailures.clear();
}
