import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chunkSource, chunkRoots, collectFiles, globToRegExp, moduleOf } from '../scripts/repo-map/chunk.mjs';

const LIT_FIXTURE = [
  "import { LitElement, html } from 'lit';", // 1
  '', // 2
  'export function formatAmount(value) {', // 3
  '  return value.toFixed(2);', // 4
  '}', // 5
  '', // 6
  'class NuBadge extends LitElement {', // 7
  '  render() {', // 8
  '    return html`<span><slot></slot></span>`;', // 9
  '  }', // 10
  '  updated(changed) {', // 11
  '    this.dataset.count = String(changed.size);', // 12
  '  }', // 13
  '}', // 14
  '', // 15
  "customElements.define('nu-badge', NuBadge);", // 16
].join('\n');

test('chunkSource cuts functions, classes, methods and custom elements with exact line ranges', () => {
  const { chunks, parseError } = chunkSource(LIT_FIXTURE, { rootLabel: 'lib', relPath: 'nuBadge/nuBadge.js' });
  assert.equal(parseError, false);
  assert.deepEqual(
    chunks.map((c) => [c.kind, c.name, c.startLine, c.endLine]),
    [
      ['function', 'formatAmount', 3, 5],
      ['class', 'NuBadge', 7, 14],
      ['method', 'NuBadge.render', 8, 10],
      ['method', 'NuBadge.updated', 11, 13],
      ['element', 'nu-badge', 16, 16],
    ],
  );
  assert.equal(chunks[0].path, 'lib/nuBadge/nuBadge.js');
  assert.equal(chunks[0].module, 'lib:nuBadge');
  assert.match(chunks[0].text, /^export function formatAmount/);
  assert.match(chunks[0].hash, /^[0-9a-f]{64}$/);
});

test('chunkSource parses TypeScript files without the jsx plugin (angle-bracket casts)', () => {
  const source = [
    'export const toNumber = (value: unknown): number => <number>value;',
    'export class Store<T> {',
    '  private items: T[] = [];',
    '  add(item: T): void { this.items.push(item); }',
    '}',
  ].join('\n');
  const { chunks, parseError } = chunkSource(source, { rootLabel: 'src', relPath: 'store.ts' });
  assert.equal(parseError, false);
  assert.deepEqual(chunks.map((c) => [c.kind, c.name]), [
    ['function', 'toNumber'],
    ['class', 'Store'],
    ['method', 'Store.add'],
  ]);
});

test('chunkSource falls back to one whole-file chunk on a syntax error', () => {
  const { chunks, parseError } = chunkSource('function broken( {\n  return 1;\n', { rootLabel: 'x', relPath: 'a/b/broken.js' });
  assert.equal(parseError, true);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].kind, 'file');
  assert.equal(chunks[0].startLine, 1);
});

test('chunkSource keeps a file without units as one chunk and truncates long text', () => {
  const long = `${'// x\n'.repeat(1000)}console.log(1);\n`;
  const { chunks } = chunkSource(long, { rootLabel: 'x', relPath: 'boot.js' });
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].kind, 'file');
  assert.equal(chunks[0].text.length, 2000);
  assert.equal(chunks[0].module, 'x:.');
});

test('moduleOf and globToRegExp', () => {
  assert.equal(moduleOf('Modules/Books/edit/BooksEdit.js'), 'Modules/Books');
  assert.equal(moduleOf('nuButton/nuButton.js'), 'nuButton');
  assert.equal(moduleOf('main.js'), '.');
  assert.ok(globToRegExp('**/*.test.js').test('a/b/c.test.js'));
  assert.ok(globToRegExp('legacy/**').test('legacy/x/y.js'));
  assert.ok(!globToRegExp('*.spec.ts').test('a/b.ts'));
});

test('collectFiles skips node_modules, dist, minified, oversized and excluded files', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'repo-map-chunk-'));
  try {
    await mkdir(path.join(dir, 'node_modules/pkg'), { recursive: true });
    await mkdir(path.join(dir, 'dist'), { recursive: true });
    await mkdir(path.join(dir, 'src/legacy'), { recursive: true });
    await writeFile(path.join(dir, 'node_modules/pkg/index.js'), 'export const a = () => 1;');
    await writeFile(path.join(dir, 'dist/bundle.js'), 'export const a = () => 1;');
    await writeFile(path.join(dir, 'src/app.min.js'), 'x');
    await writeFile(path.join(dir, 'src/big.js'), 'x'.repeat(201 * 1024));
    await writeFile(path.join(dir, 'src/legacy/old.js'), 'export const a = () => 1;');
    await writeFile(path.join(dir, 'src/ok.js'), 'export const ok = () => 1;');
    await writeFile(path.join(dir, 'src/style.scss'), '.a { color: red; }');
    const files = await collectFiles([dir], { exclude: ['legacy/**'] });
    assert.deepEqual(files.map((f) => f.rel), ['src/ok.js', 'src/style.scss']);
    const result = await chunkRoots([dir], { exclude: ['legacy/**'] });
    assert.deepEqual(result.chunks.map((c) => c.kind), ['function', 'style']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
