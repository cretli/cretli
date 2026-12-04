import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/repo-map/index.mjs');

test('CLI with --provider fake on two roots writes report.html and report.json covering both roots', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'repo-map-cli-'));
  try {
    const rootA = path.join(dir, 'front');
    const rootB = path.join(dir, 'lib');
    await mkdir(path.join(rootA, 'Modules/Books'), { recursive: true });
    await mkdir(path.join(rootB, 'nuBadge'), { recursive: true });
    await writeFile(path.join(rootA, 'Modules/Books/books.js'), 'export function total(items) {\n  return items.reduce((s, x) => s + x.price, 0);\n}\n');
    await writeFile(path.join(rootB, 'nuBadge/badge.js'), 'export function sum(items) {\n  return items.reduce((s, x) => s + x.price, 0);\n}\n');
    const out = path.join(dir, 'out');
    const { stdout } = await exec(process.execPath, [CLI, '--name', 'fixture', '--root', rootA, '--root', rootB,
      '--provider', 'fake', '--out', out, '--cache-dir', path.join(dir, 'cache')]);
    assert.match(stdout, /report: /);
    await access(path.join(out, 'report.html'));
    const data = JSON.parse(await readFile(path.join(out, 'report.json'), 'utf8'));
    const roots = new Set(data.chunks.map((c) => c.root));
    assert.deepEqual([...roots].sort(), [rootA, rootB].sort());
    assert.equal(data.meta.complete, true);
    assert.equal(data.meta.chunksEmbedded, data.meta.chunksExpected);
    assert.equal(data.points.length, data.chunks.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI --sample marks the run incomplete', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'repo-map-cli-'));
  try {
    for (let i = 0; i < 4; i += 1) await writeFile(path.join(dir, `f${i}.js`), `export function f${i}() { return ${i}; }\n`);
    const out = path.join(dir, 'out');
    await exec(process.execPath, [CLI, '--root', dir, '--provider', 'fake', '--sample', '2', '--out', out, '--cache-dir', path.join(dir, 'cache')]);
    const data = JSON.parse(await readFile(path.join(out, 'report.json'), 'utf8'));
    assert.equal(data.meta.sampled, true);
    assert.equal(data.meta.complete, false);
    assert.equal(data.chunks.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI without --root exits non-zero with a message', async () => {
  await assert.rejects(exec(process.execPath, [CLI, '--provider', 'fake']), (err) => {
    assert.notEqual(err.code, 0);
    assert.match(err.stderr, /--root is required/);
    return true;
  });
});

test('CLI rejects invalid thresholds and --sample values', async () => {
  for (const args of [['--dup-threshold', 'abc'], ['--cluster-threshold', '2'], ['--sample', '2abc'], ['--sample', '2.9'], ['--sample', '0']]) {
    await assert.rejects(exec(process.execPath, [CLI, '--root', '.', '--provider', 'fake', ...args]), (err) => {
      assert.equal(err.code, 2, args.join(' '));
      assert.match(err.stderr, /must be/);
      return true;
    });
  }
});
