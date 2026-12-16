/**
 * Architecture: the workspace registry tables are written only by
 * `lib/persist/workspaces-store.js` (the single write point that enforces the
 * unified project model). Table creation lives in the migrations module; the
 * stall-profile script bumps a meta row in a scratch copy on purpose.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TABLES = ['workspaces', 'workspace_folders', 'workspace_aliases', 'workspace_overlays', 'workspace_route_keys', 'workspace_store_meta'];
const WRITE_RE = new RegExp(`\\b(?:INSERT(?:\\s+OR\\s+\\w+)?\\s+INTO|REPLACE\\s+INTO|UPDATE|DELETE\\s+FROM)\\s+["\`]?(${TABLES.join('|')})\\b`, 'gi');
const ALLOWED = new Set([
  'lib/persist/workspaces-store.js',
  'scripts/architecture-stall-profile.mjs',
]);
const SCAN = ['lib', 'scripts', 'server.js', 'app_front'];
const EXT = /\.(?:m?js|ts)$/;

/** @param {string} rel @returns {string[]} */
function walk(rel) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) return [];
  const stat = fs.statSync(full);
  if (stat.isFile()) return EXT.test(rel) ? [rel] : [];
  return fs.readdirSync(full, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) return [];
    return walk(path.posix.join(rel, entry.name));
  });
}

test('only workspaces-store.js writes the workspace registry tables', () => {
  const offenders = [];
  for (const file of SCAN.flatMap(walk)) {
    if (ALLOWED.has(file)) continue;
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    for (const match of text.matchAll(WRITE_RE)) offenders.push(`${file}: ${match[0]}`);
  }
  assert.deepEqual(offenders, []);
});

test('the scan really sees the write point (guards against a broken pattern)', () => {
  const text = fs.readFileSync(path.join(ROOT, 'lib/persist/workspaces-store.js'), 'utf8');
  const tables = new Set([...text.matchAll(WRITE_RE)].map((match) => match[1].toLowerCase()));
  for (const table of ['workspaces', 'workspace_folders', 'workspace_aliases', 'workspace_overlays', 'workspace_route_keys']) {
    assert.ok(tables.has(table), `${table} written by workspaces-store.js`);
  }
});
