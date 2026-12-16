import { STORAGE_PRIORITIES } from '../storage/fair-queue.js';
import { createRouteHistogram, PERF_WINDOWS } from './route-histogram.js';
const windows = Object.fromEntries(Object.entries(PERF_WINDOWS).filter(([k]) => k !== '24h'));
export const storageQueueHistogram = createRouteHistogram({ maxRoutes: 8, windows });
const queues = new Set();
export function trackStorageQueue(queue) { queues.add(new WeakRef(queue)); }
export function readStorageQueueMetrics() {
  const depth = Object.fromEntries(STORAGE_PRIORITIES.map(p => [p, 0]));
  for (const ref of queues) {
    const queue = ref.deref();
    if (!queue) { queues.delete(ref); continue; }
    for (const [p, n] of Object.entries(queue.metrics().depthByPriority)) depth[p] = (depth[p] || 0) + Number(n);
  }
  const rows = new Map(storageQueueHistogram.snapshot({ top: 20 }).map(r => [r.route, r.windows]));
  return Object.fromEntries([...new Set([...Object.keys(depth), ...rows.keys()])].map(p => [p, { depth: depth[p] || 0, windows: rows.get(p) || Object.fromEntries(Object.keys(windows).map(w => [w, { count: 0, p95: 0, expired: 0, expiryRetried: 0 }])) }]));
}
