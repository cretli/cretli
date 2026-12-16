/**
 * Android test-run records and their artifact directories:
 * `data/android-test-runs/index.json` plus `data/android-test-runs/<runId>/<deviceKey>/`.
 *
 * Retention keeps at most `maxRuns` runs and `maxBytes` of artifacts; the
 * oldest finished runs are evicted together with their directory in the same
 * operation (pattern of lib/devices/run-history.js). Runs that were still
 * active when the process stopped are marked `interrupted` on load.
 */

import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../persist/atomic-write.js';
import { resolveDataPath } from '../runtime-paths.js';

export const MAX_TEST_RUNS = 50;
export const MAX_TEST_RUN_BYTES = 1024 * 1024 * 1024;
export const ACTIVE_RUN_STATUSES = Object.freeze(['awaiting-consent', 'building', 'running']);
const RUN_ID_RE = /^[a-f0-9-]{36}$/;
const DEVICE_KEY_RE = /^[A-Za-z0-9._-]{1,128}$/;
/** Artifact names a client may download. */
const ARTIFACT_RE = /^(?:result\.json|logcat\.txt|logcat-package\.txt|instrumentation\.txt|video\.mp4|screenshots\/[A-Za-z0-9_-]{1,64}\.png)$/;

/** Directory-safe key of a device (registry id or serial). */
export const deviceKeyOf = (value) => String(value || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128) || 'device';

/** @param {string} dir */
function dirSize(dir) {
  let total = 0;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(full);
    else if (entry.isFile()) { try { total += fs.statSync(full).size; } catch { /* vanished */ } }
  }
  return total;
}

/**
 * @param {{ root?: string, maxRuns?: number, maxBytes?: number }} [options]
 */
export function createAndroidTestHistory(options = {}) {
  const root = options.root || resolveDataPath('android-test-runs');
  const file = path.join(root, 'index.json');
  const maxRuns = options.maxRuns ?? MAX_TEST_RUNS, maxBytes = options.maxBytes ?? MAX_TEST_RUN_BYTES;
  /** @type {Array<Record<string, any>> | null} */
  let records = null;

  function load() {
    if (records) return records;
    try { records = JSON.parse(fs.readFileSync(file, 'utf8')).runs; } catch { records = []; }
    if (!Array.isArray(records)) records = [];
    // A run that was active when the process died never resumes.
    for (const run of records) {
      if (ACTIVE_RUN_STATUSES.includes(run.status)) { run.status = 'interrupted'; run.finishedAt = run.finishedAt || new Date().toISOString(); }
    }
    return records;
  }

  const runDir = (id) => {
    if (!RUN_ID_RE.test(String(id))) throw Object.assign(new Error('invalid-run-id'), { code: 'invalid-run-id', status: 400 });
    return path.join(root, id);
  };

  function save() {
    const list = load();
    const finished = (run) => !ACTIVE_RUN_STATUSES.includes(run.status);
    let bytes = list.reduce((sum, run) => sum + dirSize(runDir(run.id)), 0);
    for (let i = 0; i < list.length && (list.length > maxRuns || bytes > maxBytes);) {
      if (!finished(list[i])) { i++; continue; }
      const [oldest] = list.splice(i, 1);
      const dir = runDir(oldest.id);
      bytes -= dirSize(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    }
    fs.mkdirSync(root, { recursive: true });
    writeJsonAtomic(file, { schemaVersion: 1, runs: list });
  }

  return {
    root, file,
    prune: save,
    /** Inserts or replaces a run record (deep copy) and applies retention. */
    put(run) {
      const list = load();
      const index = list.findIndex((r) => r.id === run.id);
      if (index < 0) list.push(structuredClone(run)); else list[index] = structuredClone(run);
      save();
    },
    /** @param {{ workspace?: string }} [scope] */
    list({ workspace } = {}) {
      return structuredClone(load().filter((r) => r.workspace === workspace));
    },
    get(id, workspace) {
      return structuredClone(load().find((r) => r.id === id && r.workspace === workspace) || null);
    },
    /** Creates and returns the artifact directory of one device of a run. */
    deviceDir(id, deviceKey) {
      if (!DEVICE_KEY_RE.test(String(deviceKey))) throw Object.assign(new Error('invalid-device-key'), { code: 'invalid-device-key', status: 400 });
      const dir = path.join(runDir(id), deviceKey);
      fs.mkdirSync(path.join(dir, 'screenshots'), { recursive: true });
      return dir;
    },
    /**
     * Absolute path of a downloadable artifact of a run in `workspace`, or null.
     * @param {string} id @param {string} deviceKey @param {string} name @param {string|undefined} workspace
     */
    artifact(id, deviceKey, name, workspace) {
      if (!RUN_ID_RE.test(String(id)) || !DEVICE_KEY_RE.test(String(deviceKey)) || !ARTIFACT_RE.test(String(name))) return null;
      const run = load().find((r) => r.id === id && r.workspace === workspace);
      if (!run || !(run.devices || []).some((d) => d.key === deviceKey)) return null;
      const full = path.join(root, id, deviceKey, name);
      try {
        // No symlink anywhere below the store root.
        const real = fs.realpathSync(full);
        if (real !== path.join(fs.realpathSync(root), id, deviceKey, name) || !fs.statSync(real).isFile()) return null;
      } catch { return null; }
      return full;
    },
  };
}
