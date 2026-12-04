/**
 * Server snapshot collector: `ssh -F <tmp 0o600> -- <alias> snapshot`.
 *
 * The temporary config (stage 2 `renderTmpSshConfig`) has one full block per
 * hop, and **every hop uses the audit key** as `cretli-audit` with
 * `IdentitiesOnly yes`, `StrictHostKeyChecking yes`,
 * `UserKnownHostsFile ~/.ssh/cretli-known_hosts` and `BatchMode yes`. A
 * human's personal key is never used here. One call per refresh, never
 * retried:
 *
 *  - a hop whose host key is not in `cretli-known_hosts` → `host-key-unknown`
 *    without connecting (confirm it with the stage 2 key test first);
 *  - the `audit` pool (≤ 6 per endpoint per hour; a call through a bastion
 *    counts for both endpoints) → `rate-limited` without ssh;
 *  - auth refused on the bastion → `jump-needs-audit-key`; channel refused by
 *    the bastion (`administratively prohibited` / `open failed`) →
 *    `jump-target-not-permitted`; auth refused on the target →
 *    `target-auth-denied` (check `egressAddress` / `from=`);
 *  - 30 s timeout, stdout ≤ 1 MiB, JSON validated against
 *    `scripts/server-agent/snapshot.schema.json`; an unsupported
 *    `schemaVersion` is rejected before validation.
 */

import fs from 'node:fs';
import path from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { ProjectStoreError } from '../projects/validate.js';
import { assertSafeSshValue, renderTmpSshConfig, withPrivateTmpDir, writePrivateFile } from '../projects/ssh-tmp-config.js';
import { classifySshOutcome } from '../projects/ssh-match-classify.js';
import { createSshKeyInventory, defaultSshRunner } from '../projects/ssh-keys.js';
import { getSharedAuditRateLimiter } from '../projects/ssh-match.js';
import { SERVER_AGENT_DIR, serverIdentity } from './installer.js';

export const AUDIT_ACCOUNT = 'cretli-audit';
export const COLLECT_TIMEOUT_MS = 30_000;
export const COLLECT_MAX_BYTES = 1024 * 1024;
export const SUPPORTED_SCHEMA_VERSIONS = Object.freeze([1, 2]);
const MAX_SCHEMA_ERRORS = 10;

/** @type {import('ajv').ValidateFunction | null} */
let compiledSchema = null;

/** Validator of `snapshot.schema.json` (draft 2020-12), compiled once. */
export function snapshotValidator(schemaDir = SERVER_AGENT_DIR) {
  if (compiledSchema && schemaDir === SERVER_AGENT_DIR) return compiledSchema;
  const schema = JSON.parse(fs.readFileSync(path.join(schemaDir, 'snapshot.schema.json'), 'utf8'));
  const ajv = new (/** @type {any} */ (Ajv2020).default || Ajv2020)({ allErrors: true, strict: false });
  const validate = ajv.compile(schema);
  if (schemaDir === SERVER_AGENT_DIR) compiledSchema = validate;
  return validate;
}

/**
 * Parse and validate collector output. Error details carry JSON paths only,
 * never values from the server.
 * @param {string} stdout
 * @param {import('ajv').ValidateFunction} validate
 * @returns {{ ok: true, snapshot: any } | { ok: false, result: string, detail?: string }}
 */
export function parseSnapshot(stdout, validate) {
  let snapshot;
  try { snapshot = JSON.parse(stdout); } catch { return { ok: false, result: 'invalid-json' }; }
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return { ok: false, result: 'invalid-json' };
  if (snapshot.schemaVersion === undefined) snapshot.schemaVersion = 1;
  if (!SUPPORTED_SCHEMA_VERSIONS.includes(snapshot.schemaVersion)) {
    return { ok: false, result: 'unsupported-schema', detail: String(typeof snapshot.schemaVersion === 'number' ? snapshot.schemaVersion : 'missing') };
  }
  if (!validate(snapshot)) {
    const paths = (validate.errors || []).slice(0, MAX_SCHEMA_ERRORS).map((e) => `${e.instancePath || '/'} ${e.keyword}`);
    return { ok: false, result: 'schema-invalid', detail: paths.join('; ').slice(0, 500) };
  }
  if (snapshot.schemaVersion === 1 || !snapshot.ops) snapshot.ops = { installed: false, restartUnits: [], managedKeyFingerprints: [] };
  return { ok: true, snapshot };
}

/**
 * Map a failed ssh call to a collector result.
 * @param {{ code: number | null, stdout?: string, stderr: string, timedOut?: boolean, error?: string }} run
 * @param {{ targetHostname: string, bastionHostname?: string }} hops
 * @returns {{ result: string, hop: 'target' | 'bastion' | null, detail?: string }}
 */
export function classifyCollectorFailure(run, hops) {
  const stderr = String(run.stderr || '').replace(/\r/g, '');
  const via = Boolean(hops.bastionHostname);
  if (via && (/administratively prohibited/i.test(stderr) || (/open failed/i.test(stderr) && !/open failed: connect failed/i.test(stderr)))) {
    return { result: 'jump-target-not-permitted', hop: 'bastion' };
  }
  const outcome = classifySshOutcome(run, hops);
  if (outcome.result === 'denied') {
    if (outcome.hop === 'bastion') return { result: 'jump-needs-audit-key', hop: 'bastion' };
    return { result: 'target-auth-denied', hop: 'target' };
  }
  if (outcome.result === 'matched') return { result: 'error', hop: null };
  return outcome;
}

/** @param {any[]} projects */
function hostIndex(projects) {
  /** @type {Map<string, any>} */
  const hosts = new Map();
  for (const project of projects) {
    for (const env of project.environments || []) for (const host of env.hosts || []) hosts.set(host.id, host);
  }
  return hosts;
}

/**
 * @param {{
 *   projectStore: { list: () => any[] },
 *   auditKey: { identityFile: () => string },
 *   snapshotStore: ReturnType<typeof import('./snapshot-store.js').createSnapshotStore>,
 *   onJumpReady?: (bastion: any, target: any) => void,
 *   homeDir?: string, dataDir?: string, tmpRoot?: string,
 *   runner?: import('../projects/ssh-keys.js').SshRunner,
 *   limiter?: { take: (targets: Array<{ endpoint: string, hop: string }>, opts?: { caller?: string }) => any },
 *   now?: () => Date, schemaDir?: string,
 * }} opts
 */
export function createServerCollector({
  projectStore, auditKey, snapshotStore, onJumpReady, homeDir, dataDir, tmpRoot,
  runner = defaultSshRunner, limiter, now = () => new Date(), schemaDir,
}) {
  const inventory = createSshKeyInventory({ homeDir, dataDir, tmpRoot, runner, now });
  const pool = limiter || getSharedAuditRateLimiter();
  let queue = Promise.resolve();

  /**
   * @param {any} host
   * @param {string} field
   */
  function safeHop(host, field) {
    assertSafeSshValue(host.alias, `${field}.alias`);
    assertSafeSshValue(host.hostname, `${field}.hostname`);
    const port = Number(host.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ProjectStoreError('sshUnsafeValue', 400, `${field}.port`);
    return { alias: host.alias, hostname: host.hostname, port, user: AUDIT_ACCOUNT };
  }

  /**
   * @param {string} hostId
   * @param {{ caller?: string }} opts
   */
  async function collect(hostId, { caller = 'manual' } = {}) {
    const hosts = hostIndex(projectStore.list());
    const host = hosts.get(String(hostId || ''));
    if (!host) throw new ProjectStoreError('sshHostUnknown', 404, 'hostId');
    const bastionHost = host.jumpHostId ? hosts.get(host.jumpHostId) : null;
    if (host.jumpHostId && (!bastionHost || bastionHost.jumpHostId)) throw new ProjectStoreError('projectBastionUnknown', 400, 'jumpHostId');
    // A record used as a bastion is installed bastion-only (`command="/bin/false"`):
    // it has no snapshot unless the same server is also registered as a plain host.
    const all = [...hosts.values()];
    const bastionIds = new Set(all.map((h) => h.jumpHostId).filter(Boolean));
    if (bastionIds.has(host.id) && !all.some((h) => !bastionIds.has(h.id) && serverIdentity(h) === serverIdentity(host))) {
      return { result: 'bastion-only', hop: null };
    }
    const target = safeHop(host, 'target');
    const bastion = bastionHost ? safeHop(bastionHost, 'bastion') : null;
    if (bastion && bastion.alias === target.alias) throw new ProjectStoreError('sshUnsafeValue', 400, 'bastion.alias');

    const identityFile = auditKey.identityFile();
    const knownHostsFile = assertSafeSshValue(inventory.paths.cretliKnownHosts, 'knownHostsFile');

    // Host keys must have been confirmed by a human (stage 2): never connect blind.
    for (const [hop, h] of /** @type {Array<['bastion' | 'target', any]>} */ ([...(bastion ? [['bastion', bastion]] : []), ['target', target]])) {
      if (!inventory.hasConfirmedHostKey(h.hostname, h.port)) return { result: 'host-key-unknown', hop, endpoint: `${h.hostname}:${h.port}` };
    }

    const endpoints = [{ endpoint: serverIdentity(target), hop: 'target' }, ...(bastion ? [{ endpoint: serverIdentity(bastion), hop: 'bastion' }] : [])];
    const slot = pool.take(endpoints, { caller });
    if (!slot.ok) return { result: 'rate-limited', hop: slot.hop, endpoint: slot.endpoint, retryAfterMs: slot.retryAfterMs };

    const hops = { targetHostname: target.hostname, ...(bastion ? { bastionHostname: bastion.hostname } : {}) };
    return withPrivateTmpDir(async (dir) => {
      const config = writePrivateFile(path.join(dir, 'config'), renderTmpSshConfig({
        bastion: bastion ? { ...bastion, identityFile, knownHostsFile } : null,
        target: { ...target, identityFile, knownHostsFile },
      }));
      const run = await runner('ssh', ['-F', config, '--', target.alias, 'snapshot'], { timeoutMs: COLLECT_TIMEOUT_MS });
      const stdout = String(run.stdout || '');
      if (run.error === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || Buffer.byteLength(stdout, 'utf8') > COLLECT_MAX_BYTES) {
        return { result: 'output-too-large', hop: 'target' };
      }
      if (run.timedOut) return { result: 'timeout', hop: null };
      if (run.code !== 0) return classifyCollectorFailure(run, hops);
      const parsed = parseSnapshot(stdout, snapshotValidator(schemaDir));
      if (!parsed.ok) {
        const bad = /** @type {{ result: string, detail?: string }} */ (/** @type {unknown} */ (parsed));
        return { result: bad.result, hop: 'target', ...(bad.detail ? { detail: bad.detail } : {}) };
      }
      const at = now().toISOString();
      const saved = snapshotStore.save(host.id, {
        at, hostId: host.id, caller, via: bastionHost ? { bastionHostId: bastionHost.id } : null, snapshot: parsed.snapshot,
      });
      if (bastionHost && onJumpReady) onJumpReady(bastionHost, host);
      return { result: 'ok', hop: null, at: saved.at };
    }, { tmpRoot });
  }

  async function runVerb(hostId, verb, params, { caller = 'manual' } = {}) {
    if (!Array.isArray(params) || (verb !== 'logs' && verb !== 'ops-history')) throw new ProjectStoreError('sshUnsafeValue', 400, 'verb');
    if (verb === 'ops-history' && (params.length !== 1 || !/^\d{1,12}$/.test(String(params[0])))) throw new ProjectStoreError('sshUnsafeValue', 400, 'since');
    if (verb === 'ops-history' && !snapshotStore.latest(hostId)?.snapshot?.ops?.installed) return { result: 'not-installed', stdout: '' };
    if (verb === 'logs' && params.length !== 3) throw new ProjectStoreError('sshUnsafeValue', 400, 'logs');
    const [source, since, lines] = params.map(String);
    if (verb === 'logs' && (!/^(auth|sshd|fail2ban|unit:[A-Za-z0-9:._@-]{1,128})$/.test(source)
      || !/^(?:(?:[1-9]|[1-9]\d|1[0-5]\d|16[0-8])h|[1-7]d)$/.test(since) || !/^(?:[1-9]\d{0,2}|[1-4]\d\d|500)$/.test(lines) || Number(lines) > 500)) {
      throw new ProjectStoreError('sshUnsafeValue', 400, 'logs');
    }
    const hosts = hostIndex(projectStore.list()); const host = hosts.get(hostId);
    if (!host) throw new ProjectStoreError('sshHostUnknown', 404, 'hostId');
    const bastionHost = host.jumpHostId ? hosts.get(host.jumpHostId) : null;
    if (host.jumpHostId && (!bastionHost || bastionHost.jumpHostId)) throw new ProjectStoreError('projectBastionUnknown', 400, 'jumpHostId');
    const target = safeHop(host, 'target'); const bastion = bastionHost ? safeHop(bastionHost, 'bastion') : null;
    if (bastion && bastion.alias === target.alias) throw new ProjectStoreError('sshUnsafeValue', 400, 'bastion.alias');
    const identityFile = auditKey.identityFile();
    const knownHostsFile = assertSafeSshValue(inventory.paths.cretliKnownHosts, 'knownHostsFile');
    for (const { hop, host: h } of [...(bastion ? [{ hop: 'bastion', host: bastion }] : []), { hop: 'target', host: target }]) {
      if (!inventory.hasConfirmedHostKey(h.hostname, h.port)) return { result: 'host-key-unknown', hop, stdout: '' };
    }
    const endpoints = [{ endpoint: serverIdentity(target), hop: 'target' }, ...(bastion ? [{ endpoint: serverIdentity(bastion), hop: 'bastion' }] : [])];
    const slot = pool.take(endpoints, { caller });
    if (!slot.ok) return { result: 'rate-limited', stdout: '', hop: slot.hop, endpoint: slot.endpoint, retryAfterMs: slot.retryAfterMs };
    return withPrivateTmpDir(async (dir) => {
      const config = writePrivateFile(path.join(dir, 'config'), renderTmpSshConfig({
        bastion: bastion ? { ...bastion, identityFile, knownHostsFile } : null,
        target: { ...target, identityFile, knownHostsFile },
      }));
      const run = await runner('ssh', ['-F', config, '--', target.alias, verb, ...params.map(String)], { timeoutMs: COLLECT_TIMEOUT_MS });
      if (run.timedOut) return { result: 'timeout', stdout: '' };
      if (run.code !== 0) return { result: 'error', stdout: '' };
      const stdout = String(run.stdout || '');
      if (Buffer.byteLength(stdout) > COLLECT_MAX_BYTES) return { result: 'output-too-large', stdout: '' };
      return { result: 'ok', stdout };
    }, { tmpRoot });
  }

  return {
    limiter: pool,
    runVerb,
    /**
     * Collect one snapshot. Calls run one at a time per collector.
     * @param {string} hostId
     * @param {{ caller?: string }} [opts]
     */
    collect(hostId, opts = {}) {
      const run = queue.then(() => collect(hostId, opts), () => collect(hostId, opts));
      queue = run.then(() => undefined, () => undefined);
      return run;
    },
  };
}
