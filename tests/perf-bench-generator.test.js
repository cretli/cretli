import './helpers/isolated-data-dir.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  createBenchDirectory, assertBenchDirectory, generateSQLiteDataset, historyPlan, MARKER_TEXT, REPO_DATA_DIR,
} from '../scripts/perf/bench/dataset.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(REPO, 'scripts', 'perf-bench.mjs');
const TMP = fs.realpathSync(os.tmpdir());
// Keep the parent's canonical temp root while excluding application configuration and credentials.
const CHILD_ENV = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: TMP, TMP: TMP, TEMP: TMP };
const SMALL = ['--chats', '48', '--delegations', '30', '--decisions', '60', '--open-decisions', '6', '--todos', '12', '--workspaces', '3', '--history-mb', '4'];

/** Run `--generate-only` in a child process (the data dir binds once per process) and return its root. */
function generate(seed) {
  const root = path.join(TMP, `perf-gen-test-${process.pid}-${seed}-${Math.random().toString(16).slice(2)}`);
  // The child shares the temp root, but must not see the caller's CRETLI_DATA_DIR.
  const res = spawnSync(process.execPath, [CLI, '--generate-only', root, '--seed', String(seed), ...SMALL], {
    cwd: REPO, encoding: 'utf8', timeout: 120_000, env: CHILD_ENV,
  });
  assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
  const line = res.stdout.trim().split('\n').pop();
  return { root, summary: JSON.parse(line) };
}

function rows(root) {
  const counts = {};
  const texts = [];
  const chats = JSON.parse(fs.readFileSync(path.join(root, 'data', 'chats.json'), 'utf8')).chats;
  counts.chats = chats.length;
  texts.push(...chats.map((c) => c.title));
  const store = new DatabaseSync(path.join(root, 'data', 'storage', 'cretli-store.sqlite'), { readOnly: true });
  try {
    counts.history = store.prepare('SELECT count(*) AS n FROM chat_history_events').get().n;
    texts.push(...store.prepare('SELECT payload_json AS t FROM chat_history_events ORDER BY chat_id, seq').all().map((r) => r.t));
  } finally { store.close(); }
  const decisions = new DatabaseSync(path.join(root, 'data', 'decisions', 'decisions.sqlite'), { readOnly: true });
  try {
    counts.decisions = decisions.prepare('SELECT count(*) AS n FROM decisions').get().n;
    counts.open = decisions.prepare("SELECT count(*) AS n FROM decisions WHERE status = 'pending'").get().n;
    texts.push(...decisions.prepare('SELECT doc_json FROM decisions').all().map((r) => JSON.parse(r.doc_json).title));
  } finally { decisions.close(); }
  const delegations = new DatabaseSync(path.join(root, 'data', 'delegations.sqlite'), { readOnly: true });
  try {
    counts.delegations = delegations.prepare('SELECT count(*) AS n FROM delegations').get().n;
    texts.push(...delegations.prepare('SELECT json FROM delegations ORDER BY id').all().map((row) => JSON.parse(row.json).report));
  } finally { delegations.close(); }
  counts.todos = 0;
  const todoTitles = [];
  // Todo files are named after sha256(workspace path), and the path contains the random root: sort by title.
  for (const file of fs.readdirSync(path.join(root, 'data', 'todos'))) {
    const doc = JSON.parse(fs.readFileSync(path.join(root, 'data', 'todos', file), 'utf8'));
    counts.todos += doc.items.length;
    todoTitles.push(...doc.items.map((t) => t.title));
  }
  texts.push(...todoTitles.sort());
  return { counts, texts };
}

test('same seed gives the same row counts; content is generator-only', () => {
  const a = generate(7);
  const b = generate(7);
  const c = generate(8);
  try {
    const ra = rows(a.root);
    const rb = rows(b.root);
    assert.deepEqual(ra.counts, rb.counts);
    assert.deepEqual(a.summary.counts, b.summary.counts);
    assert.deepEqual(ra.counts, { chats: 48, history: a.summary.counts.historyEvents, decisions: 60, open: 6, delegations: 30, todos: 36 });
    // ~21 records of 4 KiB per chat: several appendEvents commands per chat under the 64 KiB command limit.
    assert.ok(ra.counts.history / 48 > 13, `history per chat: ${ra.counts.history / 48}`);
    // Same seed, same text (paths differ only by the root); another seed changes the content.
    assert.deepEqual(ra.texts, rb.texts);
    assert.notDeepEqual(ra.texts, rows(c.root).texts);
    // Every chat title, history record, decision and todo carries the generator marker.
    for (const text of ra.texts) assert.ok(String(text).includes(MARKER_TEXT), `foreign content: ${String(text).slice(0, 80)}`);
  } finally {
    for (const { root } of [a, b, c]) fs.rmSync(root, { recursive: true, force: true });
  }
});

test('history plan scales with the byte target and respects the retention limit', () => {
  assert.equal(historyPlan(1000, 200 * 1024 * 1024).perChat, 51);
  assert.equal(historyPlan(10, 10 * 1024 ** 3, 500).perChat, 500);
  assert.equal(historyPlan(0, 1024).perChat, 0);
});

test('refuses any data directory it did not create as a temp directory', async () => {
  assert.throws(() => assertBenchDirectory(REPO_DATA_DIR), /repository data/);
  assert.throws(() => assertBenchDirectory(path.join(REPO_DATA_DIR, 'storage')), /repository data/);
  const foreign = fs.mkdtempSync(path.join(TMP, 'perf-foreign-'));
  const owner = createBenchDirectory();
  try {
    assert.throws(() => assertBenchDirectory(foreign), /not created by this benchmark run/);
    // A copy carrying the ownership marker is still foreign.
    fs.copyFileSync(path.join(owner.root, '.cretli-perf-bench'), path.join(foreign, '.cretli-perf-bench'));
    assert.throws(() => assertBenchDirectory(foreign), /not created by this benchmark run/);
    const link = path.join(TMP, `perf-link-${process.pid}`);
    fs.symlinkSync(owner.root, link);
    try { assert.throws(() => assertBenchDirectory(link), /symlinked/); } finally { fs.unlinkSync(link); }
    // A tampered marker revokes ownership.
    assert.deepEqual(assertBenchDirectory(owner.dir), { root: owner.root, dir: owner.dir });
    fs.writeFileSync(path.join(owner.root, '.cretli-perf-bench'), 'other\n');
    assert.throws(() => assertBenchDirectory(owner.dir), /token does not match/);
    await assert.rejects(generateSQLiteDataset({ dir: foreign }), /not created by this benchmark run/);
    await assert.rejects(generateSQLiteDataset({ dir: REPO_DATA_DIR }), /repository data/);
  } finally {
    fs.rmSync(foreign, { recursive: true, force: true });
    fs.rmSync(owner.root, { recursive: true, force: true });
  }
});

test('generator refuses when the process data directory is not the owned one', () => {
  // Child process: an owned bench dir, but CRETLI_DATA_DIR points elsewhere before any lib module loads.
  const other = fs.mkdtempSync(path.join(TMP, 'perf-other-'));
  try {
    const script = `import { createBenchDirectory, generateSQLiteDataset, removeBenchDirectory } from ${JSON.stringify(path.join(REPO, 'scripts/perf/bench/dataset.mjs'))};
      const owner = createBenchDirectory();
      try { await generateSQLiteDataset({ dir: owner.dir, chats: 3, workspaces: 1 }); console.log('GENERATED'); }
      catch (e) { console.log(e.message); } finally { removeBenchDirectory(owner); }`;
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: REPO, encoding: 'utf8', timeout: 60_000, env: { ...CHILD_ENV, CRETLI_DATA_DIR: other },
    });
    assert.match(res.stdout, /Refusing to generate: the process data directory/, `${res.stdout}${res.stderr}`);
    assert.deepEqual(fs.readdirSync(other).filter((f) => !f.startsWith('.')).filter((f) => f === 'chats.json'), []);
  } finally {
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test('CLI and server entry refuse foreign directories', async () => {
  const existing = fs.mkdtempSync(path.join(TMP, 'perf-existing-'));
  try {
    for (const target of [REPO_DATA_DIR, existing, path.join(REPO, 'tmp-perf-bench-output')]) {
      const res = spawnSync(process.execPath, [CLI, '--generate-only', target, ...SMALL], { cwd: REPO, encoding: 'utf8', timeout: 60_000 });
      assert.equal(res.status, 2, `${target}: ${res.stdout}${res.stderr}`);
      assert.match(res.stderr, /Refusing --generate-only/);
    }
    assert.equal(fs.readdirSync(existing).length, 0);
    assert.equal(fs.existsSync(path.join(REPO, 'tmp-perf-bench-output')), false);
  } finally {
    fs.rmSync(existing, { recursive: true, force: true });
  }
  // The benchmark server entry exits before importing server.js unless it runs in an owned directory.
  const entry = path.join(REPO, 'scripts', 'perf', 'bench', 'server-entry.mjs');
  const fake = fs.mkdtempSync(path.join(TMP, 'perf-entry-'));
  try {
    fs.writeFileSync(path.join(fake, '.cretli-perf-bench'), 'token-a\n');
    const env = { ...CHILD_ENV, CRETLI_PERF_BENCH_ROOT: fake, CRETLI_PERF_BENCH_TOKEN: 'token-b', CRETLI_DATA_DIR: path.join(fake, 'data') };
    const noIpc = spawnSync(process.execPath, [entry], { cwd: REPO, encoding: 'utf8', timeout: 30_000, env: { ...env, CRETLI_PERF_BENCH_TOKEN: 'token-a' } });
    assert.equal(noIpc.status, 3, noIpc.stderr);
    // With an IPC channel (as the benchmark spawns it) but a token that does not match the marker.
    const child = spawn(process.execPath, [entry], { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const [code] = await once(child, 'exit');
    assert.equal(code, 3, stderr);
    assert.match(stderr, /refusing to start/);
    assert.deepEqual(fs.readdirSync(fake), ['.cretli-perf-bench']);
  } finally {
    fs.rmSync(fake, { recursive: true, force: true });
  }
});
