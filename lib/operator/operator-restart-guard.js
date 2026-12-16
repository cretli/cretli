/**
 * G3 guard (ADR decision 6): a restart requested by the internal operator happens
 * only when the server is supervised and the code delta since the last restart
 * touches no protected path. The delta is computed by the server from Git (never
 * taken from the operator), against the HEAD recorded when this process booted.
 * Anything it cannot establish fails closed: the restart becomes an owner decision.
 */

import { runGitAsync } from '../worktree/git-worktree.ts';
import { resolveProjectPath } from '../runtime-paths.js';
import { isSupervised } from '../server-restart-policy.js';
import { findProtectedPathTouches } from './operator-grants.js';

/** HEAD of the server checkout when this process booted; '' until recorded. */
let bootBaseline = '';

/**
 * Records the restart baseline once per process (called at operator boot).
 *
 * @param {{ projectRoot?: string }} [options]
 * @returns {Promise<string>} the recorded commit or ''
 */
export async function recordOperatorRestartBaseline(options = {}) {
  if (bootBaseline) return bootBaseline;
  try {
    const result = await runGitAsync(['rev-parse', 'HEAD'], options.projectRoot || resolveProjectPath(), { allowFailure: true, timeoutMs: 5_000 });
    if (result.status === 0) bootBaseline = String(result.stdout || '').trim();
  } catch { /* stays unknown: restart requests then go to the owner */ }
  return bootBaseline;
}

/** Test seam. @param {string} value */
export function setOperatorRestartBaselineForTest(value) { bootBaseline = String(value || ''); }

/**
 * Files changed since `baseline` in the checkout: committed and uncommitted
 * tracked changes plus untracked files.
 *
 * @param {string} projectRoot
 * @param {string} baseline
 * @returns {Promise<string[] | null>} null when Git cannot answer
 */
export async function readRestartDeltaFiles(projectRoot, baseline) {
  if (!baseline) return null;
  const diff = await runGitAsync(['diff', '--name-only', baseline], projectRoot, { allowFailure: true, timeoutMs: 10_000 });
  const untracked = await runGitAsync(['ls-files', '--others', '--exclude-standard'], projectRoot, { allowFailure: true, timeoutMs: 10_000 });
  if (diff.status !== 0 || untracked.status !== 0) return null;
  return [...String(diff.stdout || '').split('\n'), ...String(untracked.stdout || '').split('\n')].map((line) => line.trim()).filter(Boolean);
}

/**
 * @param {{ projectRoot?: string, baseline?: string, supervised?: boolean, deltaFiles?: string[] | null }} [input]
 *   `supervised` and `deltaFiles` are test seams; by default both are read from the host
 * @returns {Promise<{ ok: true } | { ok: false, reason: 'operator_restart_unsupervised' | 'operator_restart_delta_unknown' | 'operator_restart_protected_path', touched?: string[] }>}
 */
export async function checkOperatorRestartAllowed(input = {}) {
  const supervised = input.supervised ?? isSupervised();
  if (!supervised) return { ok: false, reason: 'operator_restart_unsupervised' };
  const projectRoot = input.projectRoot || resolveProjectPath();
  const files = input.deltaFiles !== undefined
    ? input.deltaFiles
    : await readRestartDeltaFiles(projectRoot, input.baseline ?? bootBaseline);
  if (!Array.isArray(files)) return { ok: false, reason: 'operator_restart_delta_unknown' };
  const touches = findProtectedPathTouches(files);
  if (touches.protected) return { ok: false, reason: 'operator_restart_protected_path', touched: touches.touched.slice(0, 50) };
  return { ok: true };
}
