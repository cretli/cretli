#!/usr/bin/env node
/**
 * Migrate projects and workspaces to the unified project model (v2).
 *
 * Usage:
 *   node scripts/migrate-projects-workspaces.mjs [--data-dir <dir>] --dry-run [--map <file.json>] [--allow-grants]
 *   node scripts/migrate-projects-workspaces.mjs [--data-dir <dir>] --apply [--map <file.json>] [--allow-grants]
 *   node scripts/migrate-projects-workspaces.mjs [--data-dir <dir>] --rollback [<backupDir>]
 *
 * `--apply` and `--rollback` take the exclusive migration lock first and then
 * refuse while a Cretli server runs on the data dir; the lock is held until the
 * run ends, so no second migration and no boot-time auto migration can interleave.
 * The data dir defaults to CRETLI_DATA_DIR / the server's data dir.
 * Exit codes: 0 ok, 1 error, 2 conflicts or an interrupted migration that cannot
 * resume (nothing written), 3 server running, 4 another migration holds the lock.
 * Module and rules: lib/projects/migrate-workspace-model.js, docs/projects.md.
 */
import fs from 'node:fs';
import path from 'node:path';

/**
 * @param {string[]} argv
 */
function parseArgs(argv) {
  /** @type {{ dataDir: string, mode: string, map: string, allowGrants: boolean, backupDir: string }} */
  const out = { dataDir: '', mode: '', map: '', allowGrants: false, backupDir: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-dir') out.dataDir = argv[++i] || '';
    else if (arg === '--map') out.map = argv[++i] || '';
    else if (arg === '--allow-grants') out.allowGrants = true;
    else if (arg === '--dry-run' || arg === '--apply') out.mode = arg.slice(2);
    else if (arg === '--rollback') {
      out.mode = 'rollback';
      if (argv[i + 1] && !argv[i + 1].startsWith('--')) out.backupDir = argv[++i];
    } else throw new Error(`unknown argument: ${arg}`);
  }
  if (!out.mode) throw new Error('one of --dry-run, --apply, --rollback is required');
  return out;
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (err) {
  console.error(String(err?.message || err));
  process.exit(1);
}
// The store modules resolve the data dir at import time, so set it first.
if (args.dataDir) {
  const resolved = path.resolve(args.dataDir);
  process.env.CRETLI_DATA_DIR = resolved;
  process.env.CURSOR_REMOTE_DATA_DIR = resolved;
}
const { resolveDataPath } = await import('../lib/runtime-paths.js');
const migration = await import('../lib/projects/migrate-workspace-model.js');
const dataDir = args.dataDir ? path.resolve(args.dataDir) : resolveDataPath();

/** @param {unknown} value */
const print = (value) => console.log(JSON.stringify(value, null, 2));

try {
  let map;
  if (args.map) map = JSON.parse(fs.readFileSync(path.resolve(args.map), 'utf8'));
  if (args.mode === 'dry-run') {
    const plan = migration.planWorkspaceModelMigration(dataDir, { map, allowGrants: args.allowGrants });
    print({ kind: plan.kind, ok: plan.ok, conflicts: plan.conflicts, report: plan.report });
    process.exit(plan.ok ? 0 : 2);
  }
  let lock;
  try {
    lock = migration.acquireMigrationLock(dataDir);
  } catch (err) {
    if (err?.code !== 'migration_locked') throw err;
    console.error(`Refusing --${args.mode}: ${err.message}.`);
    process.exit(4);
  }
  let exitCode = 0;
  try {
    // Checked while holding the lock, so a boot that starts now cannot migrate under us.
    if (await migration.isCretliServerRunning(dataDir)) {
      console.error(`Refusing --${args.mode}: a Cretli server is running on ${dataDir}. Stop it first.`);
      exitCode = 3;
    } else if (args.mode === 'apply') {
      const result = migration.applyWorkspaceModelMigration(dataDir, { map, allowGrants: args.allowGrants, lockHeld: true });
      print(result);
      exitCode = result.status === 'refused' ? 2 : 0;
    } else {
      print(migration.rollbackWorkspaceModelMigration(dataDir, args.backupDir, { lockHeld: true }));
    }
  } catch (err) {
    if (err?.code !== 'journal_stores_changed' && err?.code !== 'journal_unverifiable') throw err;
    console.error(err.message);
    exitCode = 2;
  } finally {
    lock.release();
  }
  process.exit(exitCode);
} catch (err) {
  console.error(`migration failed (${err?.code || 'error'}): ${err?.message || err}`);
  process.exit(1);
}
