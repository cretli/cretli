/**
 * Key ↔ host match test: a human-only action (REST/UI, no MCP tool).
 *
 * One attempt:
 *  1. resolve the host, its bastion (one hop at most) and one chosen key per
 *     hop; a bastion without a chosen key stops with `jump-needs-key`;
 *  2. reject unsafe values before anything runs (`assertSafeSshValue`);
 *  3. host keys, bastion first: a hop whose key is not in
 *     `~/.ssh/cretli-known_hosts` is fetched (`ssh-keyscan` for a direct host
 *     or the bastion, an `accept-new` probe through the bastion for a target
 *     behind it) and the attempt stops with `host-key-unknown` until a human
 *     confirms the fingerprint; the target is not looked at while the bastion
 *     is unconfirmed;
 *  4. `ssh -F <tmp> -- <alias> true` with the strict option set per hop.
 *
 * Every network call is counted per real endpoint (`hostname:port`): at most
 * 3 in 10 minutes, host-key fetches included, a call through a bastion counts
 * for both. Calls run one at a time and are never retried automatically.
 */

import fs from 'node:fs';
import path from 'node:path';
import { LIMITS, ProjectStoreError } from './validate.js';
import { assertSafeSshValue, renderTmpSshConfig, withPrivateTmpDir, writePrivateFile } from './ssh-tmp-config.js';
import { classifySshOutcome } from './ssh-match-classify.js';
import {
  createSshKeyInventory, defaultSshRunner, fingerprintOfBlob, parseKeygenLine, parsePublicKeyLine, parseSshG,
} from './ssh-keys.js';

export const RATE_LIMIT_MAX = 3;
export const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const PENDING_TTL_MS = 15 * 60 * 1000;
const SSH_TIMEOUT_MS = 30_000;

/**
 * Sliding-window counter per endpoint.
 * @param {{ max?: number, windowMs?: number, now?: () => number }} [opts]
 */
export function createEndpointRateLimiter({ max = RATE_LIMIT_MAX, windowMs = RATE_LIMIT_WINDOW_MS, now = () => Date.now() } = {}) {
  /** @type {Map<string, number[]>} */
  const hits = new Map();
  /** @param {string} endpoint */
  function recent(endpoint) {
    const cutoff = now() - windowMs;
    const list = (hits.get(endpoint) || []).filter((t) => t > cutoff);
    hits.set(endpoint, list);
    return list;
  }
  return {
    /**
     * Count one call against every endpoint, or none when any is exhausted.
     * @param {Array<{ endpoint: string, hop: string }>} targets
     * @returns {{ ok: true } | { ok: false, hop: string, endpoint: string, retryAfterMs: number }}
     */
    take(targets) {
      for (const t of targets) {
        const hitsForEndpoint = recent(t.endpoint);
        if (hitsForEndpoint.length >= max) {
          return { ok: false, hop: t.hop, endpoint: t.endpoint, retryAfterMs: Math.max(0, hitsForEndpoint[hitsForEndpoint.length - max] + windowMs - now()) };
        }
      }
      const at = now();
      for (const t of targets) recent(t.endpoint).push(at);
      return { ok: true };
    },
    /** @param {string} endpoint */
    count(endpoint) { return recent(endpoint).length; },
  };
}

/**
 * The `audit` pool (stage 4b): connections made with the audit key, at most
 * 6 per endpoint per hour, shared by the manual refresh, the daily job
 * (stage 5) and agent tools (stage 6). Agent calls may only start while fewer
 * than `max - reserved` connections were made in the window, so the last two
 * stay available to the schedule and the human.
 */
export const AUDIT_POOL = Object.freeze({ max: 6, reserved: 2, windowMs: 60 * 60 * 1000 });
export const AUDIT_CALLERS = Object.freeze(['manual', 'schedule', 'agent']);

/**
 * Sliding-window limiter of the `audit` pool. Same `take(targets)` contract
 * as `createEndpointRateLimiter`, plus the caller kind.
 * @param {{ max?: number, reserved?: number, windowMs?: number, now?: () => number }} [opts]
 */
export function createAuditRateLimiter({
  max = AUDIT_POOL.max, reserved = AUDIT_POOL.reserved, windowMs = AUDIT_POOL.windowMs, now = () => Date.now(),
} = {}) {
  /** @type {Map<string, Array<{ at: number, caller: string }>>} */
  const hits = new Map();
  /** @param {string} endpoint */
  function recent(endpoint) {
    const cutoff = now() - windowMs;
    const list = (hits.get(endpoint) || []).filter((h) => h.at > cutoff);
    hits.set(endpoint, list);
    return list;
  }
  return {
    pool: 'audit',
    /**
     * Count one connection against every endpoint, or none when any is exhausted.
     * @param {Array<{ endpoint: string, hop: string }>} targets
     * @param {{ caller?: string }} [opts]
     * @returns {{ ok: true } | { ok: false, hop: string, endpoint: string, retryAfterMs: number }}
     */
    take(targets, { caller = 'manual' } = {}) {
      if (!AUDIT_CALLERS.includes(caller)) throw new ProjectStoreError('projectInvalid', 400, 'caller');
      const limit = caller === 'agent' ? max - reserved : max;
      for (const t of targets) {
        const hitsForEndpoint = recent(t.endpoint);
        if (hitsForEndpoint.length >= limit) {
          const oldestRequiredExpiry = hitsForEndpoint[hitsForEndpoint.length - limit];
          return { ok: false, hop: t.hop, endpoint: t.endpoint, retryAfterMs: Math.max(0, oldestRequiredExpiry.at + windowMs - now()) };
        }
      }
      const at = now();
      for (const t of targets) recent(t.endpoint).push({ at, caller });
      return { ok: true };
    },
    /** @param {string} endpoint */
    count(endpoint) { return recent(endpoint).length; },
  };
}

/** @type {ReturnType<typeof createAuditRateLimiter> | null} */
let sharedAuditLimiter = null;

/** Process-wide `audit` pool, so every caller of the audit key shares one budget. */
export function getSharedAuditRateLimiter() {
  if (!sharedAuditLimiter) sharedAuditLimiter = createAuditRateLimiter();
  return sharedAuditLimiter;
}

/** @param {{ hostname: string, port: number }} host */
export function endpointOf(host) {
  return `${host.hostname}:${host.port}`;
}

/**
 * Read a file Cretli created itself in the private temporary directory.
 * @param {string} file
 */
function readTmp(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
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
 *   projectStore: ReturnType<typeof import('./store.js').createProjectStore>,
 *   homeDir?: string, dataDir?: string, tmpRoot?: string,
 *   runner?: import('./ssh-keys.js').SshRunner, instance?: string,
 *   limiter?: ReturnType<typeof createEndpointRateLimiter>, now?: () => Date,
 * }} opts
 */
export function createSshMatchService({ projectStore, homeDir, dataDir, tmpRoot, runner = defaultSshRunner, instance, limiter, now = () => new Date() }) {
  const inventory = createSshKeyInventory({ homeDir, dataDir, tmpRoot, runner, instance, now });
  const rate = limiter || createEndpointRateLimiter({ now: () => now().getTime() });
  /** Host keys fetched but not confirmed yet, by endpoint. */
  /** @type {Map<string, { lines: string[], fingerprints: string[], at: number }>} */
  const pending = new Map();
  /** One attempt at a time per service: calls are sequential by design. */
  let queue = Promise.resolve();

  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  function serial(fn) {
    const run = queue.then(fn, fn);
    queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * Resolve the identity file of the chosen key for one hop.
   * @param {string} fingerprint
   * @param {string} hop
   * @param {string[]} inAgent
   */
  async function identityFor(fingerprint, hop, inAgent) {
    const record = inventory.keyStore.list().find((k) => k.fingerprint === fingerprint && k.location?.instance === inventory.instance);
    if (!record) throw new ProjectStoreError('sshKeyUnknown', 400, `${hop}.keyFingerprint`);
    if (record.location.kind === 'file') {
      const file = assertSafeSshValue(record.location.path, `${hop}.identityFile`);
      if (!inAgent.includes(fingerprint)) {
        // OpenSSH (not Cretli) opens the key: with an empty passphrase it only
        // succeeds for an unencrypted key; the public key on stdout is ignored.
        const probe = await runner('ssh-keygen', ['-y', '-P', '', '-f', file]);
        if (probe.code !== 0) {
          if (/passphrase/i.test(probe.stderr)) return { needsAgent: true, file };
          return { error: String(probe.stderr || '').trim().split(/\r?\n/).pop()?.slice(0, 200) || 'ssh-keygen failed', file };
        }
      }
      return { needsAgent: false, file };
    }
    return { needsAgent: false, file: inventory.ensureCretliKeyFile(record) };
  }

  /**
   * @param {any} host
   * @param {string} field
   */
  function safeHost(host, field) {
    assertSafeSshValue(host.alias, `${field}.alias`);
    assertSafeSshValue(host.hostname, `${field}.hostname`);
    if (host.user) assertSafeSshValue(host.user, `${field}.user`);
    const port = Number(host.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ProjectStoreError('sshUnsafeValue', 400, `${field}.port`);
    return { alias: host.alias, hostname: host.hostname, port, user: host.user || '' };
  }

  /**
   * @param {string} hostname
   * @param {number} port
   * @param {string[]} lines - `<type> <base64>` pairs
   */
  function rememberPending(hostname, port, lines) {
    const fingerprints = [...new Set(lines.map((l) => fingerprintOfBlob(l.split(' ')[1])))];
    pending.set(`${hostname}:${port}`, { lines, fingerprints, at: now().getTime() });
    return fingerprints;
  }

  /** @param {string} text - known_hosts lines */
  function keyLinesOf(text) {
    const out = [];
    for (const raw of String(text || '').split(/\r?\n/)) {
      const parts = raw.trim().split(/\s+/);
      if (parts.length < 3 || raw.trim().startsWith('#')) continue;
      const pub = parsePublicKeyLine(`${parts[1]} ${parts[2]}`);
      if (pub) out.push(pub.publicKey);
    }
    return out;
  }

  /**
   * One rate-limited call.
   * @param {Array<{ endpoint: string, hop: string }>} endpoints
   * @param {string} command
   * @param {string[]} args
   */
  async function limitedRun(endpoints, command, args) {
    const slot = /** @type {{ ok: boolean, hop?: string, endpoint?: string, retryAfterMs?: number }} */ (rate.take(endpoints));
    if (!slot.ok) return { limited: { result: 'rate-limited', hop: slot.hop, endpoint: slot.endpoint, retryAfterMs: slot.retryAfterMs } };
    return { run: await runner(command, args, { timeoutMs: SSH_TIMEOUT_MS }) };
  }

  /**
   * @param {{ hostId: string, keyFingerprint: string, bastionKeyFingerprint?: string }} input
   */
  async function attempt(input) {
    const hosts = hostIndex(projectStore.list());
    const hostId = String(input?.hostId || '');
    const host = hosts.get(hostId);
    if (!host) throw new ProjectStoreError('sshHostUnknown', 404, 'hostId');
    const bastionHost = host.jumpHostId ? hosts.get(host.jumpHostId) : null;
    if (host.jumpHostId && (!bastionHost || bastionHost.jumpHostId)) throw new ProjectStoreError('projectBastionUnknown', 400, 'jumpHostId');

    const target = safeHost(host, 'target');
    const bastion = bastionHost ? safeHost(bastionHost, 'bastion') : null;
    const keyFp = String(input?.keyFingerprint || '');
    const bastionFp = String(input?.bastionKeyFingerprint || '');
    if (!keyFp) throw new ProjectStoreError('sshKeyUnknown', 400, 'target.keyFingerprint');
    if (bastion && !bastionFp) return { result: 'jump-needs-key', hop: 'bastion' };
    if (bastion && bastion.alias === target.alias) throw new ProjectStoreError('sshUnsafeValue', 400, 'bastion.alias');

    // Reject an unrecordable match before any subprocess or rate-limited call.
    for (const [subject, fingerprint, hop] of [[host, keyFp, 'target'], [bastionHost, bastionFp, 'bastion']]) {
      if (subject && subject.keyRefs.length >= LIMITS.keyRefs && !subject.keyRefs.includes(fingerprint)) {
        throw new ProjectStoreError('sshKeyRefsFull', 409, `${hop}.keyFingerprint`);
      }
    }

    const knownHostsFile = assertSafeSshValue(inventory.paths.cretliKnownHosts, 'knownHostsFile');
    const agent = await inventory.agentKeys();
    const inAgent = agent.keys.map((k) => k.fingerprint);
    const bastionId = bastion ? await identityFor(bastionFp, 'bastion', inAgent) : null;
    if (bastionId?.needsAgent) return { result: 'needs-agent', hop: 'bastion' };
    if (bastionId?.error) return { result: 'error', hop: 'bastion', detail: bastionId.error };
    const targetId = await identityFor(keyFp, 'target', inAgent);
    if (targetId.needsAgent) return { result: 'needs-agent', hop: 'target' };
    if (targetId.error) return { result: 'error', hop: 'target', detail: targetId.error };

    const targetEp = { endpoint: endpointOf(target), hop: 'target' };
    const bastionEp = bastion ? { endpoint: endpointOf(bastion), hop: 'bastion' } : null;
    const hops = { targetHostname: target.hostname, ...(bastion ? { bastionHostname: bastion.hostname } : {}) };
    const bastionBlock = bastion ? { ...bastion, identityFile: bastionId.file, knownHostsFile } : null;
    const targetBlock = { ...target, identityFile: targetId.file, knownHostsFile };

    return withPrivateTmpDir(async (dir) => {
      // Host keys: the bastion first; the target only once the bastion is confirmed.
      for (const hop of bastion ? [/** @type {const} */ ('bastion'), /** @type {const} */ ('target')] : [/** @type {const} */ ('target')]) {
        const h = hop === 'bastion' ? /** @type {any} */ (bastion) : target;
        if (inventory.hasConfirmedHostKey(h.hostname, h.port)) continue;
        if (hop === 'bastion' || !bastion) {
          const ep = hop === 'bastion' ? /** @type {any} */ (bastionEp) : targetEp;
          const out = await limitedRun([ep], 'ssh-keyscan', ['-p', String(h.port), '--', h.hostname]);
          if (out.limited) return out.limited;
          const lines = keyLinesOf(out.run.stdout);
          if (!lines.length) {
            // ssh-keyscan reports nothing useful on stderr beyond a timeout or a refusal.
            const timedOut = out.run.timedOut || /timed out|timeout/i.test(out.run.stderr);
            const detail = String(out.run.stderr || '').trim().split(/\r?\n/).pop()?.slice(0, 200) || '';
            return { result: timedOut ? 'timeout' : 'error', hop, ...(detail && !timedOut ? { detail } : {}) };
          }
          return { result: 'host-key-unknown', hop, endpoint: ep.endpoint, fingerprints: rememberPending(h.hostname, h.port, lines) };
        }
        // Target behind the bastion: ssh-keyscan cannot go through a jump host.
        const probeKnownHosts = writePrivateFile(path.join(dir, 'probe_known_hosts'), '');
        const probeConfig = writePrivateFile(path.join(dir, 'probe_config'), renderTmpSshConfig({
          bastion: bastionBlock,
          target: { ...targetBlock, knownHostsFile: assertSafeSshValue(probeKnownHosts, 'knownHostsFile'), hostKeyProbe: true },
        }));
        const out = await limitedRun([targetEp, /** @type {any} */ (bastionEp)], 'ssh', ['-F', probeConfig, '--', target.alias, 'true']);
        if (out.limited) return out.limited;
        const listed = await runner('ssh-keygen', ['-lf', probeKnownHosts]);
        const fingerprints = listed.code === 0 ? listed.stdout.split(/\r?\n/).map(parseKeygenLine).filter(Boolean) : [];
        const lines = keyLinesOf(readTmp(probeKnownHosts));
        if (!fingerprints.length || !lines.length) {
          const c = classifySshOutcome(out.run, hops);
          return { result: c.result === 'matched' || c.result === 'denied' ? 'error' : c.result, hop: c.hop, ...(c.detail ? { detail: c.detail } : {}) };
        }
        return { result: 'host-key-unknown', hop: 'target', endpoint: targetEp.endpoint, fingerprints: rememberPending(target.hostname, target.port, lines) };
      }

      const config = writePrivateFile(path.join(dir, 'config'), renderTmpSshConfig({ bastion: bastionBlock, target: targetBlock }));
      const out = await limitedRun(bastionEp ? [targetEp, bastionEp] : [targetEp], 'ssh', ['-F', config, '--', target.alias, 'true']);
      if (out.limited) return out.limited;
      const outcome = classifySshOutcome(out.run, hops);
      if (outcome.result !== 'matched') return outcome;
      const at = now().toISOString();
      projectStore.recordKeyMatch(host.id, keyFp, at);
      if (bastionHost) projectStore.recordKeyMatch(bastionHost.id, bastionFp, at);
      return { result: 'matched', hop: null, at };
    }, { tmpRoot });
  }

  return {
    inventory,
    limiter: rate,
    /** @param {Parameters<typeof attempt>[0]} input */
    testMatch(input) { return serial(() => attempt(input)); },
    /**
     * Human confirmation of a fetched host key: append it to
     * `cretli-known_hosts` and record the fingerprint on the host.
     * @param {{ hostId: string, hop?: string, fingerprint: string }} input
     */
    confirmHostKey(input) {
      const hosts = hostIndex(projectStore.list());
      const host = hosts.get(String(input?.hostId || ''));
      if (!host) throw new ProjectStoreError('sshHostUnknown', 404, 'hostId');
      const subject = input?.hop === 'bastion' ? hosts.get(host.jumpHostId || '') : host;
      if (!subject) throw new ProjectStoreError('sshHostUnknown', 404, 'hop');
      const key = `${subject.hostname}:${subject.port}`;
      const entry = pending.get(key);
      const fingerprint = String(input?.fingerprint || '');
      if (!entry || now().getTime() - entry.at > PENDING_TTL_MS || !entry.fingerprints.includes(fingerprint)) {
        throw new ProjectStoreError('sshHostKeyNotPending', 409, 'fingerprint');
      }
      const lines = entry.lines.filter((l) => fingerprintOfBlob(l.split(' ')[1]) === fingerprint);
      inventory.appendConfirmedHostKeys(subject.hostname, subject.port, lines);
      pending.delete(key);
      projectStore.addHostKeyFingerprint(subject.id, fingerprint);
      return { ok: true, hostId: subject.id, fingerprint };
    },
    /**
     * Candidate keys for a host: IdentityFile entries of `ssh -G <alias>` that
     * match an inventoried key, and keys that matched before.
     * @param {string} hostId
     */
    async candidates(hostId) {
      const hosts = hostIndex(projectStore.list());
      const host = hosts.get(String(hostId || ''));
      if (!host) throw new ProjectStoreError('sshHostUnknown', 404, 'hostId');
      const keys = inventory.keyStore.list().filter((k) => k.location?.instance === inventory.instance);
      /** @param {any} h */
      async function forHost(h) {
        if (!h) return [];
        const out = new Set((h.keyMatches || []).map((/** @type {any} */ m) => m.fingerprint));
        try {
          const res = await runner('ssh', ['-G', '--', assertSafeSshValue(h.alias, 'alias')]);
          if (res.code === 0) {
            const files = parseSshG(res.stdout, path.dirname(inventory.paths.sshDir)).identityFiles;
            for (const k of keys) if (k.location.kind === 'file' && files.includes(k.location.path)) out.add(k.fingerprint);
          }
        } catch { /* An unsafe alias has no config candidates. */ }
        return [...out];
      }
      return {
        target: await forHost(host),
        bastion: await forHost(host.jumpHostId ? hosts.get(host.jumpHostId) : null),
        jumpHostId: host.jumpHostId || '',
      };
    },
  };
}
