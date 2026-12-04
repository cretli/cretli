import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { builtinModules } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Lint-style guard: lib/persist modules resolve the data dir when they load, so a test that imports them before
// tests/helpers/isolated-data-dir.js writes into the real data dir (on 2026-11-26 that emptied data/chats.json).
// Every tests/**/*.test.js with a static import from lib/persist must import the helper before any non-builtin module.

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const HELPER = path.join(TESTS_DIR, 'helpers', 'isolated-data-dir.js');

/**
 * Existing files that break the rule (most set the data dir through another fixture or a dynamic import). Only new
 * violations fail; fix a file and drop it from this list.
 */
const KNOWN_VIOLATIONS = new Set([
  'builtin-harness-providers.test.js',
  'delegation-phase3-sqlite-checklist.test.js',
  'mcp-external.test.js',
  'model-pick-leaf-size.test.js',
  'operator-journal.test.js',
  'server-diagnostics.test.js',
  'startup-lockout-workspace.test.js',
  'todo-integration-simple-proof.test.js',
  'todo-lock-timing.test.js',
  'todo-manual-worktree.test.js',
  'todos-store-contract.test.js',
  'unclassified-error-todo.test.js',
  'usage-acceptance-usage.test.js',
  'usage-diagnostics.test.js',
  'usage-ledger-idempotency.test.js',
  'usage-ledger.test.js',
  'usage-limit-paused.test.js',
  'usage-persist.test.js',
  'usage-privacy.test.js',
  'usage-rates.test.js',
  'wakeups-persist.test.js',
  'watcher-phases.test.js',
  'workspace-watcher-duplicate-review.test.js',
  'workspace-watcher-worktree.test.js',
  'workspace-watchers-cache.test.js',
  'workspace-watchers-noop-mutation.test.js',
]);

const BUILTINS = new Set(builtinModules);
const STATIC_IMPORT_RE = /^\s*import\s+(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/gm;

/** @param {string} dir @returns {string[]} */
function testFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name === 'fixtures' ? [] : testFiles(full);
    return entry.name.endsWith('.test.js') ? [full] : [];
  });
}

/** @param {string} spec */
const isBuiltin = (spec) => spec.startsWith('node:') || BUILTINS.has(spec.split('/')[0]);

/**
 * @param {string} file
 * @returns {string | null} why the file breaks the rule, or null
 */
export function isolationViolation(file) {
  const specs = [...fs.readFileSync(file, 'utf8').matchAll(STATIC_IMPORT_RE)].map((m) => m[1]);
  const dir = path.dirname(file);
  const importsPersist = specs.some((spec) => spec.startsWith('.') && path.resolve(dir, spec).includes(`${path.sep}lib${path.sep}persist${path.sep}`));
  if (!importsPersist) return null;
  const first = specs.find((spec) => !isBuiltin(spec));
  if (first && first.startsWith('.') && path.resolve(dir, first) === HELPER) return null;
  return `first non-builtin import is ${first}`;
}

test('tests importing lib/persist load the isolated data dir helper first', () => {
  const fresh = [];
  for (const file of testFiles(TESTS_DIR)) {
    const rel = path.relative(TESTS_DIR, file).split(path.sep).join('/');
    const why = isolationViolation(file);
    if (why && !KNOWN_VIOLATIONS.has(rel)) fresh.push(`${rel}: ${why}`);
  }
  assert.deepEqual(fresh, [], `Add "import './helpers/isolated-data-dir.js';" as the first import of:\n${fresh.join('\n')}`);
});

test('the guard recognises the helper and flags a late import', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-isolation-guard-'));
  try {
    const helperRel = path.relative(dir, HELPER).split(path.sep).join('/');
    const persistRel = path.relative(dir, path.join(TESTS_DIR, '..', 'lib', 'persist', 'chats-persist.js')).split(path.sep).join('/');
    const good = path.join(dir, 'good.test.js');
    const bad = path.join(dir, 'bad.test.js');
    fs.writeFileSync(good, `import fs from 'node:fs';\nimport '${helperRel}';\nimport { x } from '${persistRel}';\n`);
    fs.writeFileSync(bad, `import { x } from '${persistRel}';\nimport '${helperRel}';\n`);
    assert.equal(isolationViolation(good), null);
    assert.match(String(isolationViolation(bad)), /chats-persist\.js/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
