/**
 * Server audit findings: `data/server-findings.json` (0o600, atomic rename,
 * directory 0o700).
 *
 * Lifecycle of one finding (identified by `key` = rule + concrete detail):
 *  - first detection → `open`, `episodeId` = detection time;
 *  - the rule stops emitting it → `resolved`;
 *  - the rule emits it again after `resolved` → `open` with a **new**
 *    `episodeId` (reopen time), reported in `reopened`;
 *  - the same state twice within one episode changes nothing but `lastSeen`.
 *
 * `acknowledge(findingId, note)` applies to that concrete grant/value only: a
 * different detail is a different key and therefore a new finding. An
 * acknowledged grant is added to the host's expected access
 * (`expectedAccess(hostId)` = baseline grants + acknowledged grants).
 *
 * Use **one shared instance per process** (`getSharedFindingsStore`): routes and
 * the scheduled job must not keep separate copies. Every operation re-reads the
 * file, so the store holds no stale cache either way.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveDataPath } from '../runtime-paths.js';
import { ID_RE, ProjectStoreError } from '../projects/validate.js';
import { buildExpectedAccess, grantsFromSnapshot, toGrant, variantKey } from './access-grants.js';

export const FINDINGS_FILE_NAME = 'server-findings.json';
export const FINDINGS_SCHEMA_VERSION = 1;
const MAX_NOTE = 2000;

function storageError() {
  return new ProjectStoreError('serverFindingsStorageUnavailable', 503);
}

/** @param {unknown} hostId */
function assertHostId(hostId) {
  if (typeof hostId !== 'string' || !ID_RE.test(hostId)) throw new ProjectStoreError('sshHostUnknown', 404, 'hostId');
  return hostId;
}

/** @param {Date | string | number | undefined} at */
function isoOf(at) {
  const d = at instanceof Date ? at : at === undefined ? new Date() : new Date(at);
  if (!Number.isFinite(d.getTime())) throw new ProjectStoreError('serverFindingsInvalidTime', 400, 'now');
  return d.toISOString();
}

/** @param {any} value */
function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * @param {{ file?: string, dataDir?: string }} [opts]
 */
export function createFindingsStore({ file, dataDir } = {}) {
  const target = file || path.join(dataDir || resolveDataPath(), FINDINGS_FILE_NAME);

  function empty() {
    return { schemaVersion: FINDINGS_SCHEMA_VERSION, hosts: {} };
  }

  /** @returns {{ schemaVersion: number, hosts: Record<string, any> }} */
  function read() {
    let text;
    try { text = fs.readFileSync(target, 'utf8'); } catch (err) {
      if (/** @type {any} */ (err)?.code === 'ENOENT') return empty();
      throw storageError();
    }
    let data;
    // A corrupt file is never silently replaced: that would erase acknowledgements.
    try { data = JSON.parse(text); } catch { throw storageError(); }
    if (!data || typeof data !== 'object' || typeof data.hosts !== 'object' || data.hosts === null) throw storageError();
    return data;
  }

  /** @param {any} data */
  function write(data) {
    const dir = path.dirname(target);
    const temporary = path.join(dir, `.${path.basename(target)}.${randomUUID()}.tmp`);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(temporary, `${JSON.stringify(data)}\n`, { mode: 0o600, flag: 'wx' });
      fs.chmodSync(temporary, 0o600);
      fs.renameSync(temporary, target);
    } catch {
      try { fs.unlinkSync(temporary); } catch { /* May not exist. */ }
      throw storageError();
    }
  }

  /**
   * @param {any} data
   * @param {string} hostId
   */
  function hostOf(data, hostId) {
    if (!data.hosts[hostId]) data.hosts[hostId] = { baseline: null, acknowledgedGrants: [], findings: [] };
    const host = data.hosts[hostId];
    if (!Array.isArray(host.findings)) host.findings = [];
    if (!Array.isArray(host.acknowledgedGrants)) host.acknowledgedGrants = [];
    return host;
  }

  return {
    file: target,
    runtimeState(hostId) { return clone(read().hosts[assertHostId(hostId)]?.runtime || {}); },
    updateRuntimeState(hostId, value) {
      assertHostId(hostId);
      const data = read();
      hostOf(data, hostId).runtime = clone(value);
      write(data);
    },

    /**
     * Merge one evaluation of the rules into the host's findings.
     * @param {string} hostId
     * @param {any[]} findings - output of `evaluateRules`
     * @param {Date | string} [now]
     * @returns {{ opened: any[], reopened: any[], resolved: any[] }}
     */
    applyFindings(hostId, findings, now, scope = null) {
      assertHostId(hostId);
      const at = isoOf(now);
      const data = read();
      const host = hostOf(data, hostId);
      /** @type {Map<string, any>} */
      const byKey = new Map(host.findings.map((f) => [f.key, f]));
      const opened = [];
      const reopened = [];
      const resolved = [];
      const present = new Set();
      for (const input of Array.isArray(findings) ? findings : []) {
        if (!input || typeof input.key !== 'string' || present.has(input.key)) continue;
        present.add(input.key);
        const existing = byKey.get(input.key);
        if (!existing) {
          const record = {
            id: input.id, key: input.key, ruleId: input.ruleId, severity: input.severity, hostId,
            title: input.title, details: input.details ?? {}, ...(scope ? { scope } : {}),
            episodeId: at, firstSeen: at, lastSeen: at, state: 'open',
            acknowledgedAt: null, note: null, resolvedAt: null,
          };
          host.findings.push(record);
          byKey.set(record.key, record);
          opened.push(clone(record));
          continue;
        }
        Object.assign(existing, { severity: input.severity, title: input.title, details: input.details ?? {}, ...(scope ? { scope } : {}), lastSeen: at });
        if (existing.state === 'resolved') {
          Object.assign(existing, { state: 'open', episodeId: at, acknowledgedAt: null, note: null, resolvedAt: null });
          reopened.push(clone(existing));
        }
      }
      for (const record of host.findings) {
        if (record.state === 'resolved' || present.has(record.key) || (scope && record.scope !== scope)) continue;
        Object.assign(record, { state: 'resolved', resolvedAt: at });
        resolved.push(clone(record));
      }
      write(data);
      return { opened, reopened, resolved };
    },

    /**
     * Acknowledge an open finding with a note. A grant finding adds that exact
     * grant (account, fingerprint, options) to the expected access.
     * @param {string} findingId
     * @param {string} [note]
     * @param {Date | string} [now]
     */
    acknowledge(findingId, note = '', now) {
      const at = isoOf(now);
      const data = read();
      for (const [hostId, host] of Object.entries(data.hosts)) {
        const record = (host.findings || []).find((/** @type {any} */ f) => f.id === findingId);
        if (!record) continue;
        if (record.state === 'resolved') throw new ProjectStoreError('serverFindingResolved', 409, 'findingId');
        hostOf(data, hostId);
        Object.assign(record, { state: 'acknowledged', acknowledgedAt: at, note: String(note ?? '').slice(0, MAX_NOTE) });
        const grant = record.details?.grant;
        if (grant && typeof grant.account === 'string' && typeof grant.fingerprint === 'string') {
          const plain = toGrant(grant);
          if (!host.acknowledgedGrants.some((/** @type {any} */ g) => variantKey(g) === variantKey(plain))) {
            host.acknowledgedGrants.push({ ...plain, findingId, acknowledgedAt: at, note: record.note });
          }
        }
        write(data);
        return clone(record);
      }
      throw new ProjectStoreError('serverFindingUnknown', 404, 'findingId');
    },

    /**
     * Store the baseline grants (first snapshot) once; later calls keep it.
     * @param {string} hostId
     * @param {any} snapshotRecord - record or bare snapshot
     * @param {Date | string} [now]
     */
    recordBaseline(hostId, snapshotRecord, now) {
      assertHostId(hostId);
      const data = read();
      const host = hostOf(data, hostId);
      if (!host.baseline) {
        host.baseline = { at: snapshotRecord?.at ? isoOf(snapshotRecord.at) : isoOf(now), grants: grantsFromSnapshot(snapshotRecord).map(toGrant) };
        write(data);
      }
      return clone(host.baseline);
    },

    /**
     * Expected access of a host, or null before its baseline is recorded.
     * @param {string} hostId
     */
    expectedAccess(hostId) {
      assertHostId(hostId);
      const host = read().hosts[hostId];
      if (!host?.baseline) return null;
      return buildExpectedAccess({ baseline: host.baseline.grants, acknowledged: host.acknowledgedGrants });
    },

    /** @param {string} hostId */
    listByHost(hostId) {
      assertHostId(hostId);
      return clone(read().hosts[hostId]?.findings || []);
    },

    /** Findings in state `open` across every host. */
    listOpen() {
      return Object.values(read().hosts).flatMap((h) => (h.findings || []).filter((/** @type {any} */ f) => f.state === 'open')).map(clone);
    },

    /** @param {string} hostId */
    removeHost(hostId) {
      assertHostId(hostId);
      const data = read();
      if (!data.hosts[hostId]) return;
      delete data.hosts[hostId];
      write(data);
    },
  };
}

/** @type {Map<string, ReturnType<typeof createFindingsStore>>} */
const shared = new Map();

/**
 * The process-wide store for a data directory (or explicit file in tests).
 * @param {{ file?: string, dataDir?: string }} [opts]
 */
export function getSharedFindingsStore(opts = {}) {
  const file = opts.file || path.join(opts.dataDir || resolveDataPath(), FINDINGS_FILE_NAME);
  let store = shared.get(file);
  if (!store) {
    store = createFindingsStore({ file });
    shared.set(file, store);
  }
  return store;
}

/** Drop shared instances (tests only). */
export function resetSharedFindingsStoresForTests() {
  shared.clear();
}
