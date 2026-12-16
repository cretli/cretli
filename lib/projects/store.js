/**
 * Global project/environment registry persisted in `data/projects.json`.
 *
 * The file is small and read on every call, so the REST routes and the MCP
 * tools (which may run in another module instance) always see the same state.
 * Writes are atomic (temporary file + rename) with mode 0o600, following
 * `lib/fleet/registry.js`. A corrupt file is never overwritten: reads fail with
 * `projectStorageUnavailable` until a human repairs it.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { resolveDataPath } from '../runtime-paths.js';
import { ProjectStoreError, checkRegistryIntegrity, normalizeProjectInput } from './validate.js';

export { ProjectStoreError } from './validate.js';

export const PROJECTS_FILE_NAME = 'projects.json';
const FILE_VERSION = 1;
const INSTANCE_ID_RE = /^[a-f0-9]{16}$/;
/**
 * `meta.workspaceModel` marker: present once the install runs the unified
 * project model (projects paired 1:1 with registry rows, folder roles). Absent
 * means legacy mode. See lib/projects/workspace-model.js.
 */
export const WORKSPACE_MODEL_V2 = 'v2';
const WORKSPACE_MODEL_VALUES = new Set([WORKSPACE_MODEL_V2]);

function storageError() {
  return new ProjectStoreError('projectStorageUnavailable', 503);
}

/**
 * @typedef {{ version: number, meta: { instanceId: string, workspaceModel?: string } & Record<string, any>, projects: any[] }} ProjectsDocument
 */

/**
 * @param {{ dataDir?: string }} [opts]
 */
export function createProjectStore({ dataDir } = {}) {
  const file = path.join(dataDir || resolveDataPath(), PROJECTS_FILE_NAME);

  /** @returns {ProjectsDocument} */
  function read() {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (/** @type {any} */ (err)?.code === 'ENOENT') return { version: FILE_VERSION, meta: { instanceId: '' }, projects: [] };
      throw storageError();
    }
    let doc;
    try { doc = JSON.parse(raw); } catch { throw storageError(); }
    if (!doc || typeof doc !== 'object' || !Array.isArray(doc.projects)) throw storageError();
    const instanceId = String(doc.meta?.instanceId || '');
    if (instanceId && !INSTANCE_ID_RE.test(instanceId)) throw storageError();
    const workspaceModel = doc.meta?.workspaceModel;
    if (workspaceModel !== undefined && !WORKSPACE_MODEL_VALUES.has(workspaceModel)) throw storageError();
    try { fs.chmodSync(file, 0o600); } catch { /* Best effort: a read-only mount still serves reads. */ }
    // Every meta key is carried through so a write never drops the model marker
    // (or a key written by a newer build).
    const meta = doc.meta && typeof doc.meta === 'object' && !Array.isArray(doc.meta) ? doc.meta : {};
    return { version: FILE_VERSION, meta: { ...meta, instanceId }, projects: doc.projects };
  }

  /** @param {ProjectsDocument} doc */
  function write(doc) {
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(temporary, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, file);
    } catch {
      try { fs.unlinkSync(temporary); } catch { /* The temporary file may not have been created. */ }
      throw storageError();
    }
  }

  /**
   * @param {ProjectsDocument} doc
   * @param {any[]} nextProjects
   * @param {Record<string, any>} [metaPatch] - meta keys to set (`undefined` removes a key)
   */
  function commit(doc, nextProjects, metaPatch = {}) {
    const previousHostIds = new Set(
      doc.projects.flatMap((p) => (p.environments || []).flatMap((e) => (e.hosts || []).map((h) => h.id))),
    );
    checkRegistryIntegrity(nextProjects, previousHostIds);
    // The instance id is minted on the first write and kept for the lifetime of the file.
    const instanceId = doc.meta.instanceId || randomBytes(8).toString('hex');
    /** @type {ProjectsDocument['meta']} */
    const meta = { ...doc.meta, ...metaPatch, instanceId };
    for (const key of Object.keys(meta)) if (meta[key] === undefined) delete meta[key];
    write({ version: FILE_VERSION, meta, projects: nextProjects });
  }

  /**
   * Compensation of a two-store write: put back a document read before the write,
   * byte-for-byte in content (meta and marker included).
   * @param {ProjectsDocument} previous
   */
  function restoreDocument(previous) {
    write(previous);
  }

  /**
   * Replace the whole project list (registry write guard). Integrity is checked
   * like every other write and the meta (marker included) is kept.
   * @param {any[]} nextProjects
   */
  function replaceProjects(nextProjects) {
    commit(read(), nextProjects);
  }

  /** @param {string} id */
  function findIndex(doc, id) {
    const index = doc.projects.findIndex((p) => p?.id === id);
    if (index < 0) throw new ProjectStoreError('projectNotFound', 404);
    return index;
  }

  /**
   * Replace one host (found anywhere in the registry) through the normal
   * validation path; the project's `updatedAt` moves forward.
   * @param {string} hostId
   * @param {(host: any) => any} change
   */
  function mutateHost(hostId, change) {
    const doc = read();
    let found = null;
    const next = doc.projects.map((project) => {
      const environments = (project.environments || []).map((env) => ({
        ...env,
        hosts: (env.hosts || []).map((host) => {
          if (host.id !== hostId) return host;
          found = change(host);
          return found;
        }),
      }));
      if (!environments.some((env) => env.hosts.some((h) => h.id === hostId))) return project;
      const { id, createdAt, updatedAt: _u, ...rest } = project;
      return { id, ...normalizeProjectInput({ ...rest, environments }), createdAt, updatedAt: new Date().toISOString() };
    });
    if (!found) throw new ProjectStoreError('sshHostUnknown', 404, 'hostId');
    commit(doc, next);
    return found;
  }

  return {
    file,
    readDocument: read,
    replaceProjects,
    restoreDocument,
    /** @returns {any[]} */
    list() {
      return read().projects;
    },
    /** @param {string} id */
    get(id) {
      return read().projects.find((p) => p?.id === id) || null;
    },
    /**
     * Stable random id of this registry; empty until the first write.
     * Internal: used for per-instance file names, never exposed over MCP.
     */
    instanceId() {
      return read().meta.instanceId;
    },
    /**
     * The `meta.workspaceModel` marker, or '' in legacy mode.
     * @returns {string}
     */
    workspaceModel() {
      return String(read().meta.workspaceModel || '');
    },
    /**
     * Set (`'v2'`) or clear (`''`) the workspace model marker; projects are kept as they are.
     * Callers (the migration) own the decision; this only persists it.
     * @param {string} value
     */
    setWorkspaceModel(value) {
      const next = String(value || '');
      if (next && !WORKSPACE_MODEL_VALUES.has(next)) throw new ProjectStoreError('projectInvalid', 400, 'workspaceModel');
      const doc = read();
      commit(doc, doc.projects, { workspaceModel: next || undefined });
      return next;
    },
    /** Mint and persist the instance id when the file has none yet. */
    ensureInstanceId() {
      const doc = read();
      if (!doc.meta.instanceId) commit(doc, doc.projects);
      return read().meta.instanceId;
    },
    /** @param {unknown} input */
    create(input) {
      const doc = read();
      const now = new Date().toISOString();
      const project = { id: randomUUID(), ...normalizeProjectInput(input), createdAt: now, updatedAt: now };
      commit(doc, [...doc.projects, project]);
      return project;
    },
    /**
     * Full replacement of the editable fields; omitted fields keep their value.
     * @param {string} id
     * @param {unknown} input
     */
    update(id, input) {
      const doc = read();
      const index = findIndex(doc, id);
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new ProjectStoreError('projectInvalid', 400, 'project');
      }
      const old = doc.projects[index];
      const { id: _id, createdAt: _c, updatedAt: _u, ...current } = old;
      const project = {
        id,
        ...normalizeProjectInput({ ...current, ...input }),
        createdAt: old.createdAt,
        updatedAt: new Date().toISOString(),
      };
      const next = [...doc.projects];
      next[index] = project;
      commit(doc, next);
      return project;
    },
    /**
     * Record a successful key test: the key fingerprint becomes a `keyRef` of
     * the host and `keyMatches` keeps the latest time per fingerprint.
     * @param {string} hostId
     * @param {string} fingerprint
     * @param {string} at - ISO time
     */
    recordKeyMatch(hostId, fingerprint, at) {
      return mutateHost(hostId, (host) => {
        const keyRefs = host.keyRefs.includes(fingerprint) ? host.keyRefs : [...host.keyRefs, fingerprint];
        const others = (host.keyMatches || []).filter((m) => m.fingerprint !== fingerprint);
        return { ...host, keyRefs, keyMatches: [...others, { fingerprint, at }].slice(-20) };
      });
    },
    /**
     * Record a host key fingerprint confirmed by a human.
     * @param {string} hostId
     * @param {string} fingerprint
     */
    addHostKeyFingerprint(hostId, fingerprint) {
      return mutateHost(hostId, (host) => (host.hostKeyFingerprints.includes(fingerprint)
        ? host
        : { ...host, hostKeyFingerprints: [...host.hostKeyFingerprints, fingerprint] }));
    },
    /** Set the human-controlled server audit visibility policy for an environment. */
    setEnvironmentAgentRead(environmentId, value) {
      if (!['off', 'audit', 'audit+logs'].includes(value)) throw new ProjectStoreError('projectInvalid', 400, 'agentRead');
      const doc = read(); let found = false;
      const next = doc.projects.map((project) => {
        let projectChanged = false;
        const environments = (project.environments || []).map((env) => {
          if (env.id !== environmentId) return env;
          found = true; projectChanged = true; return { ...env, agentRead: value };
        });
        return projectChanged ? { ...project, environments } : project;
      });
      if (!found) throw new ProjectStoreError('projectNotFound', 404, 'environmentId');
      commit(doc, next);
      return next.flatMap((project) => project.environments).find((env) => env.id === environmentId);
    },
    setEnvironmentAgentOps(environmentId, value, confirmProduction = false) {
      if (!['off', 'propose'].includes(value)) throw new ProjectStoreError('projectInvalid', 400, 'agentOps');
      const doc = read(); let found = false;
      const next = doc.projects.map((project) => {
        let projectChanged = false;
        const environments = (project.environments || []).map((env) => {
          if (env.id !== environmentId) return env;
          if (env.kind === 'production' && value === 'propose' && !confirmProduction) throw new ProjectStoreError('ops-production-confirm', 400);
          found = true; projectChanged = true; return { ...env, agentOps: value };
        });
        return projectChanged ? { ...project, environments } : project;
      });
      if (!found) throw new ProjectStoreError('projectNotFound', 404, 'environmentId');
      commit(doc, next);
      return next.flatMap((project) => project.environments).find((env) => env.id === environmentId);
    },
    /**
     * Set or clear the egress address of a host (the address/CIDR a bastion
     * connects to its targets from). Validated like every host field: a value
     * that is not an IPv4/IPv6 address or CIDR is `projectInvalid` (400).
     * @param {string} hostId
     * @param {unknown} value - empty string clears it
     */
    setEgressAddress(hostId, value) {
      if (value !== undefined && value !== null && typeof value !== 'string') {
        throw new ProjectStoreError('projectInvalid', 400, 'egressAddress');
      }
      const next = String(value || '').trim();
      return mutateHost(hostId, (host) => {
        const { egressAddress: _old, ...rest } = host;
        return next ? { ...rest, egressAddress: next } : rest;
      });
    },
    /** @param {string} id */
    remove(id) {
      const doc = read();
      const index = findIndex(doc, id);
      commit(doc, doc.projects.filter((_, i) => i !== index));
    },
  };
}
