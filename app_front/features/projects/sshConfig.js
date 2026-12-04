/**
 * Pure helpers for the generated ssh config and "Connect" in the Projects panel.
 */

/** Error codes of the config status and connect routes that have a translation. */
export const SSH_CONFIG_ERRORS = Object.freeze([
  'sshAliasUnknown', 'sshAliasNotInFile', 'projectNoWorkspace', 'connectUnavailable',
  'sshConfigFileForeign', 'sshConfigFileSymlink', 'sshConfigDirUnsafe', 'sshConfigUnavailable',
  'sshConfigForbidden', 'sshUnsafeValue',
]);

/** Reasons a registry host is left out of the generated file. */
export const SKIPPED_REASONS = Object.freeze(['aliasDuplicate', 'unsafeValue', 'jumpHostUnavailable']);

/**
 * Translation key for a route error body; unknown codes fall back to the
 * generic "could not write" message.
 * @param {any} body
 */
export function sshConfigErrorKey(body) {
  const code = SSH_CONFIG_ERRORS.includes(body?.error) ? body.error : 'sshConfigUnavailable';
  return `projects.ssh.errors.${code}`;
}

/**
 * State of the Include line: `present` (top level), `inside-block`
 * (conditional, inside Host/Match) or `missing`.
 * @param {any} status - body of POST /api/projects/ssh/config/refresh
 */
export function includeState(status) {
  if (!status?.include?.present) return 'missing';
  return status.include.beforeFirstHost ? 'present' : 'inside-block';
}

/**
 * Per-host status keyed by host id.
 * @param {any} status
 * @returns {Map<string, any>}
 */
export function hostStatusMap(status) {
  return new Map((status?.hosts || []).map((/** @type {any} */ h) => [h.hostId, h]));
}

/**
 * Aliases flagged as conflicting, sorted and unique.
 * @param {any} status
 */
export function conflictAliases(status) {
  return [...new Set((status?.hosts || []).filter((/** @type {any} */ h) => h.conflict).map((/** @type {any} */ h) => h.alias))].sort();
}
