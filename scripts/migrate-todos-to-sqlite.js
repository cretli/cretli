#!/usr/bin/env node
/**
 * Offline todos migration tool (JSON documents <-> SQLite store). Run with every Cretli writer stopped.
 * It never touches a running server. Production is not switched by merely having this tool: the
 * `todos-backend.json` marker is written only by `--apply`, after verification.
 *
 *   --data-dir D --dataset-generation G                  plan (same as --dry-run); prints manifest + plan hash
 *   --data-dir D --dataset-generation G --apply --confirm-plan HASH [--phase4-cutover]
 *   rehearse --data-dir D --dataset-generation G [--staging-dir S] [--keep]
 *                                                        import + full verification into a staging dir OUTSIDE D;
 *                                                        writes nothing into D and never writes a marker
 *   rollback-export --data-dir D --out O                 fresh logical export (documents + receipts/fencing sidecar)
 *   rollback-verify --export-dir O [--data-dir D]
 *   rollback-source --data-dir D --source-dir S          is S an acceptable rollback source? (old JSON after ACK: no)
 *   rollback-activate --data-dir D --export-dir O        replace todos/ with the export and select legacy-rollback
 *
 * `--apply` publishes the `sqlite` marker and so switches the backend at the next server start. Against the
 * live data dir (`<repo>/data` or the configured CRETLI_DATA_DIR) it is refused unless `--phase4-cutover` is
 * passed: the production cutover waits for the phase 4 gates (docs/todo-scalable-architecture.md section 4).
 * Rehearse on a copy instead.
 *
 * Output is JSON with codes and counts only (no todo text). See docs/storage-contract.md.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  activateTodosRollback, applyTodosMigration, assertTodosRollbackSource, exportTodosRollback, planTodosMigration,
  rehearseTodosMigration, verifyTodosRollbackExport,
} from '../lib/storage/todos-migration.js';
import { TodosBackendError } from '../lib/persist/todos-backend-marker.js';

const OPTIONS = {
  'data-dir': { type: 'string' },
  'dataset-generation': { type: 'string' },
  'confirm-plan': { type: 'string' },
  'min-quiet-ms': { type: 'string' },
  out: { type: 'string' },
  'export-dir': { type: 'string' },
  'source-dir': { type: 'string' },
  'staging-dir': { type: 'string' },
  keep: { type: 'boolean', default: false },
  'phase4-cutover': { type: 'boolean', default: false },
  apply: { type: 'boolean', default: false },
  'dry-run': { type: 'boolean', default: false },
  help: { type: 'boolean', default: false },
};

/** @param {string} name @param {Record<string, unknown>} values @returns {string} */
function need(name, values) {
  const value = values[name];
  if (typeof value !== 'string' || !value) throw new TodosBackendError('cli_usage', `Missing --${name}`);
  return value;
}

/** @param {unknown} value */
function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

/** @param {string} p @returns {string} */
function realOrResolved(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

/**
 * The live data dirs this tool must not switch without an explicit cutover: the project `data/` and the
 * configured data dir (same env names as lib/runtime-paths.js; resolved here without its test write guard).
 *
 * @param {string} dataDir
 */
function isLiveDataDir(dataDir) {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const configured = String(process.env.CRETLI_DATA_DIR || process.env.CURSOR_REMOTE_DATA_DIR || '').trim();
  const live = [path.join(projectRoot, 'data'), ...(configured ? [path.resolve(projectRoot, configured)] : [])].map(realOrResolved);
  return live.includes(realOrResolved(dataDir));
}

/** @param {string} command @param {Record<string, any>} values @returns {number} */
function run(command, values) {
  const minQuietMs = values['min-quiet-ms'] === undefined ? undefined : Number(values['min-quiet-ms']);
  if (command === 'rollback-export') {
    const result = exportTodosRollback({ dataDir: need('data-dir', values), outDir: need('out', values) });
    print({ mode: 'rollback-export', outDir: result.outDir, manifestHash: result.manifestHash, totals: result.manifest.totals });
    return 0;
  }
  if (command === 'rollback-verify') {
    const result = verifyTodosRollbackExport({ exportDir: need('export-dir', values), dataDir: values['data-dir'] });
    print({ mode: 'rollback-verify', manifestHash: result.manifestHash, totals: result.totals });
    return 0;
  }
  if (command === 'rollback-source') {
    print({ mode: 'rollback-source', ...assertTodosRollbackSource({ dataDir: need('data-dir', values), sourceDir: need('source-dir', values) }) });
    return 0;
  }
  if (command === 'rollback-activate') {
    const result = activateTodosRollback({ dataDir: need('data-dir', values), exportDir: need('export-dir', values) });
    print({ mode: 'rollback-activate', manifestHash: result.manifestHash, preservedDirectory: result.preservedDirectory, backend: result.marker.backend });
    return 0;
  }
  if (command === 'rehearse') {
    const tempParent = values['staging-dir'] ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'todos-rehearsal-'));
    const stagingDir = values['staging-dir'] || path.join(/** @type {string} */ (tempParent), 'store');
    let result;
    try {
      result = rehearseTodosMigration({
        dataDir: need('data-dir', values), datasetGeneration: need('dataset-generation', values), stagingDir, keep: values.keep, minQuietMs,
      });
    } finally {
      if (tempParent && !values.keep) fs.rmSync(tempParent, { recursive: true, force: true });
    }
    print({ mode: 'rehearse', manifestHash: result.manifestHash, totals: result.totals, verification: result.verification, store: result.store });
    return 0;
  }
  if (command !== 'migrate') throw new TodosBackendError('cli_usage', `Unknown command ${command}`);
  const common = { dataDir: need('data-dir', values), datasetGeneration: need('dataset-generation', values), minQuietMs };
  if (!values.apply || values['dry-run']) {
    const plan = planTodosMigration(common);
    print({ mode: 'plan', ...plan, files: plan.files.length > 50 ? `${plan.files.length} files (see totals)` : plan.files });
    return 0;
  }
  if (isLiveDataDir(common.dataDir) && !values['phase4-cutover']) {
    throw new TodosBackendError('todos_cutover_not_approved', 'Refusing to publish the sqlite marker in the live data dir; the production cutover needs the phase 4 gates (--phase4-cutover). Rehearse on a copy instead.');
  }
  const result = applyTodosMigration({ ...common, confirmPlanHash: need('confirm-plan', values) });
  print({ mode: 'apply', manifestHash: result.manifestHash, totals: result.totals, verification: result.verification, backend: result.marker.backend });
  return 0;
}

try {
  const { values, positionals } = /** @type {{ values: Record<string, any>, positionals: string[] }} */ (parseArgs({ options: /** @type {any} */ (OPTIONS), allowPositionals: true }));
  if (values.help) {
    process.stdout.write('See the header of scripts/migrate-todos-to-sqlite.js\n');
    process.exit(0);
  }
  process.exit(run(positionals[0] ?? 'migrate', values));
} catch (error) {
  const e = /** @type {any} */ (error);
  process.stderr.write(`${JSON.stringify({ ok: false, code: e?.code ?? 'error', message: String(e?.message ?? e), details: e?.details })}\n`);
  process.exit(2);
}
