/** One bounded metadata scheduler for all mounted sidebar parents, including inactive ones. */
import { discoverNativeSubagents } from './nativeSubagentsApi.js';

/** @type {Map<string, Set<(agents: any[]) => void>>} */
const subscribers = new Map();
let timer = null;
let queued = null;
let inflight = false;
let addedDuringRead = false;

let drawerObserver = null;

/** Rows of a closed drawer are not on screen; their metadata waits for the next open. */
function isDrawerClosed() {
  return document.getElementById('app-sidebar')?.hidden === true;
}

/** Refresh as soon as the drawer opens instead of waiting up to one poll interval. */
function watchDrawer() {
  if (drawerObserver || typeof MutationObserver === 'undefined') return;
  const aside = document.getElementById('app-sidebar');
  if (!aside) return;
  drawerObserver = new MutationObserver(() => { if (!aside.hidden) schedule(); });
  drawerObserver.observe(aside, { attributes: true, attributeFilter: ['hidden'] });
}

async function refresh() {
  if (inflight || document.hidden || isDrawerClosed()) return;
  inflight = true;
  const snapshot = [...subscribers.entries()];
  try {
    // Sequential batches cap both concurrent work and the metadata response size.
    for (let offset = 0; offset < snapshot.length; offset += 16) {
      const batch = snapshot.slice(offset, offset + 16).filter(([id, listeners]) => subscribers.get(id) === listeners);
      if (!batch.length) continue;
      try {
        const { parents } = await discoverNativeSubagents(batch.map(([id]) => id));
        for (const [id, listeners] of batch) {
          if (subscribers.get(id) !== listeners) continue;
          for (const listener of listeners) listener(parents[id] || []);
        }
      } catch { /* Keep the last projection on transient errors; retry at the next shared tick. */ }
    }
  } finally {
    inflight = false;
    if (addedDuringRead) { addedDuringRead = false; schedule(); }
  }
}

function schedule() {
  if (queued !== null) return;
  queued = setTimeout(() => { queued = null; void refresh(); }, 0);
}

/** @param {string} parentId @param {(agents: any[]) => void} listener */
export function subscribeNativeSubagentDiscovery(parentId, listener) {
  if (!parentId) return () => {};
  if (!subscribers.has(parentId)) {
    subscribers.set(parentId, new Set());
    if (inflight) addedDuringRead = true;
    else schedule();
  }
  subscribers.get(parentId).add(listener);
  if (timer === null) timer = setInterval(() => { void refresh(); }, 5000);
  watchDrawer();
  return () => {
    const listeners = subscribers.get(parentId);
    listeners?.delete(listener);
    if (listeners?.size === 0) subscribers.delete(parentId);
    if (!subscribers.size) {
      clearInterval(timer); timer = null;
      clearTimeout(queued); queued = null;
    }
  };
}
