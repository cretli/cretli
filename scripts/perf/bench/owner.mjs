// Benchmark directory ownership. This module must not import anything from lib/: lib/runtime-paths.js
// resolves the data directory once at import time, so the benchmark binds CRETLI_DATA_DIR to its own
// temp directory (bindBenchDataDir) before any application module is loaded.
//
// Ownership rule: the benchmark only uses a directory created by createBenchDirectory() in this
// process. A copied or pre-existing directory never qualifies (the registry is process-local), and the
// repository data/ directory can never be one because it is not a direct child of os.tmpdir().
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const REPO_DATA_DIR = path.join(REPO_ROOT, 'data');
const MARKER = '.cretli-perf-bench';

/** @type {Map<string, string>} realpath of root -> owner token */
const owned = new Map();

/**
 * Create a fresh, private benchmark root under the OS temp directory and register it as owned by
 * this process. Layout: `<root>/data` (CRETLI_DATA_DIR), `<root>/home` (HOME), `<root>/workspaces`.
 *
 * @returns {{ root: string, dir: string, home: string, token: string }}
 */
export function createBenchDirectory() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-perf-bench-')));
  fs.chmodSync(root, 0o700);
  const token = randomBytes(16).toString('hex');
  const dir = path.join(root, 'data');
  const home = path.join(root, 'home');
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.mkdirSync(home, { mode: 0o700 });
  fs.writeFileSync(path.join(root, MARKER), `${token}\n`, { mode: 0o600 });
  owned.set(root, token);
  return { root, dir, home, token };
}

/**
 * Refuse any data directory this process did not create with createBenchDirectory(): the real
 * data/, an arbitrary path, a symlink, or a copy carrying a stale ownership file.
 *
 * @param {string} dir the data directory (`<root>/data`) or the root itself
 * @returns {{ root: string, dir: string }}
 */
export function assertBenchDirectory(dir) {
  const refuse = (why) => { throw new Error(`Refusing benchmark data directory ${dir}: ${why}`); };
  if (typeof dir !== 'string' || !dir) refuse('no directory');
  const resolved = path.resolve(dir);
  if (resolved === REPO_DATA_DIR || resolved.startsWith(`${REPO_DATA_DIR}${path.sep}`)) refuse('the repository data/ directory is never used');
  let real;
  try { real = fs.realpathSync(resolved); } catch { refuse('it does not exist'); }
  if (real !== resolved) refuse('symlinked paths are not accepted');
  const root = path.basename(real) === 'data' ? path.dirname(real) : real;
  if (path.dirname(root) !== fs.realpathSync(os.tmpdir())) refuse('it is not a direct child of the temporary directory');
  const token = owned.get(root);
  if (!token) refuse('it was not created by this benchmark run');
  let marker = '';
  try { marker = fs.readFileSync(path.join(root, MARKER), 'utf8').trim(); } catch { /* handled below */ }
  if (marker !== token) refuse('the ownership token does not match');
  return { root, dir: path.join(root, 'data') };
}

/**
 * Point this process's data directory at an owned benchmark directory. Must run before the first
 * application module is imported; generateSQLiteDataset verifies the binding took effect.
 */
export function bindBenchDataDir(owner) {
  const { dir } = assertBenchDirectory(owner.dir);
  process.env.CRETLI_DATA_DIR = dir;
  process.env.CURSOR_REMOTE_DATA_DIR = dir;
  return dir;
}

/** Remove a benchmark root (only one this process owns). */
export function removeBenchDirectory(owner) {
  const { root } = assertBenchDirectory(owner.root);
  owned.delete(root);
  fs.rmSync(root, { recursive: true, force: true });
}

/** Release ownership without deleting (used when `--generate-only` hands the directory over). */
export function releaseBenchDirectory(owner) {
  const { root } = assertBenchDirectory(owner.root);
  owned.delete(root);
  return root;
}
