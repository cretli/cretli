/** Read-only client for the native subagent API. Nothing here can start or control an agent. */

/** @param {string} url */
async function getJson(url) {
  const res = await fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  if (!res.ok || !body?.ok) throw Object.assign(new Error(body?.code || `http_${res.status}`), { code: body?.code || `http_${res.status}` });
  return body;
}

/** @type {Map<string, Promise<any>>} */
const inflight = new Map();
/** Concurrent callers of the same URL share one in-flight GET; settled results are never reused. @param {string} url */
function sharedGet(url) {
  const hit = inflight.get(url);
  if (hit) return hit;
  const promise = getJson(url);
  inflight.set(url, promise);
  const drop = () => { if (inflight.get(url) === promise) inflight.delete(url); };
  promise.then(drop, drop);
  return promise;
}
const base = (parentId) => `/api/chats/${encodeURIComponent(parentId)}/native-subagents`;

/**
 * Sidebar metadata only; the server authorizes each parent and caps a batch at 16. The parent set
 * is normalized so components asking for the same parents in any order share one request.
 * @param {string[]} parentIds
 */
export const discoverNativeSubagents = (parentIds) => sharedGet(`/api/native-subagents/discovery?${new URLSearchParams({ parents: [...new Set(parentIds)].sort().join(',') })}`);

/** Panel and sidebar of the same parent share one in-flight list. @param {string} parentId @returns {Promise<{ subagents: any[], hidden?: string }>} */
export const listNativeSubagents = (parentId) => sharedGet(base(parentId));

/** @param {string} parentId @param {string} id */
export const getNativeSubagent = (parentId, id) => getJson(`${base(parentId)}/${encodeURIComponent(id)}`).then((b) => b.subagent);

/**
 * @param {string} parentId @param {string} id
 * @param {{ after?: number, before?: number, limit?: number }} [query]
 * @returns {Promise<{ entries: any[], prevCursor: number | null, nextCursor: number | null, headSeq: number }>}
 */
export function readNativeSubagentPage(parentId, id, query = {}) {
  const params = new URLSearchParams();
  for (const key of ['after', 'before', 'limit']) if (Number.isInteger(query[key])) params.set(key, String(query[key]));
  const qs = params.toString();
  return getJson(`${base(parentId)}/${encodeURIComponent(id)}/messages${qs ? `?${qs}` : ''}`);
}
