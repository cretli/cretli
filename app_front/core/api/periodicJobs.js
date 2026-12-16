/** Settings → Background jobs: client for `lib/routes/periodic-jobs-routes.js`. */
import { apiFetchJson } from './runtime.js';

/**
 * @returns {Promise<{ ok: boolean, available?: boolean, jobs?: object[], measurements?: object[], error?: string }>}
 */
export async function getPeriodicJobs() {
  return apiFetchJson('/api/periodic-jobs', undefined, 'getPeriodicJobs');
}

/**
 * Runs one job now. 200 `ok`, 202 `running` (still in progress), 404
 * `not_found`, 409 `disabled` / `already_running`, 500 `job_failed`.
 *
 * @param {string} id
 * @returns {Promise<{ ok: boolean, status?: string, code?: string, error?: string, job?: object|null }>}
 */
export async function runPeriodicJobNow(id) {
  return apiFetchJson(`/api/periodic-jobs/${encodeURIComponent(id)}/run`, { method: 'POST' }, 'runPeriodicJobNow', { timeoutMs: 30000 });
}

/**
 * @param {string} id
 * @param {boolean} enabled
 * @returns {Promise<{ ok: boolean, code?: string, error?: string, job?: object|null }>}
 */
export async function setPeriodicJobEnabled(id, enabled) {
  return apiFetchJson(`/api/periodic-jobs/${encodeURIComponent(id)}/enabled`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: enabled === true }),
  }, 'setPeriodicJobEnabled');
}
