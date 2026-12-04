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
const listInflight = new Map();
const base = (parentId) => `/api/chats/${encodeURIComponent(parentId)}/native-subagents`;

/** Sidebar metadata only; the server authorizes each parent and caps a batch at 16. @param {string[]} parentIds */
export const discoverNativeSubagents = (parentIds) => getJson(`/api/native-subagents/discovery?${new URLSearchParams({ parents: parentIds.join(',') })}`);

/** @param {string} parentId @returns {Promise<{ subagents: any[], hidden?: string }>} */
export function listNativeSubagents(parentId) {
  // Share one in-flight GET between panel and sidebar of the same parent. Settled results are never reused.
  const hit = listInflight.get(parentId);
  if (hit) return hit;
  const promise = getJson(base(parentId));
  listInflight.set(parentId, promise);
  const drop = () => { if (listInflight.get(parentId) === promise) listInflight.delete(parentId); };
  promise.then(drop, drop);
  return promise;
}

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
