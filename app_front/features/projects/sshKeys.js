/**
 * Pure helpers for the SSH key views of the Projects panel.
 */

export const KEY_TEST_RESULTS = Object.freeze([
  'matched', 'denied', 'needs-agent', 'jump-needs-key', 'host-key-unknown', 'host-key-changed', 'timeout', 'rate-limited', 'error',
]);
export const EDITABLE_KINDS = Object.freeze(['agent', 'bitwarden', 'external']);
export const SSH_ERRORS = Object.freeze([
  'sshUnsafeValue', 'sshKeyUnknown', 'sshHostUnknown', 'sshHostKeyNotPending', 'sshKeyStorageUnavailable',
]);

/** @param {string} result */
export function resultTone(result) {
  if (result === 'matched') return 'success';
  if (result === 'host-key-unknown' || result === 'jump-needs-key' || result === 'needs-agent') return 'warning';
  return 'error';
}

/**
 * Select options for one hop: candidate keys (ssh -G IdentityFile, earlier
 * matches) first, then every other key of this instance.
 * @param {any[]} keys - records of the current instance
 * @param {string[]} candidates - fingerprints
 * @param {(key: string) => string} t
 */
export function keyOptions(keys, candidates, t) {
  const label = (/** @type {any} */ k) => {
    const where = k.location.kind === 'file' ? k.location.path : (k.location.itemName || t(`projects.keys.kind.${k.location.kind}`));
    return `${k.comment || k.type} · ${where} · ${k.fingerprint.slice(0, 19)}…`;
  };
  const wanted = new Set(candidates || []);
  const first = keys.filter((k) => wanted.has(k.fingerprint)).map((k) => ({ value: k.fingerprint, label: `★ ${label(k)}` }));
  const rest = keys.filter((k) => !wanted.has(k.fingerprint)).map((k) => ({ value: k.fingerprint, label: label(k) }));
  return [{ value: '', label: t('projects.keys.chooseKey') }, ...first, ...rest];
}

/**
 * Every host of the registry with its project, for the key test dialog.
 * @param {any[]} projects
 */
export function allHosts(projects) {
  return (projects || []).flatMap((p) => (p.environments || []).flatMap((env) => (env.hosts || []).map((host) => ({ ...host, project: p.name, environment: env.label }))));
}
