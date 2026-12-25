import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { formatManifest, withPostImages, withScreenshots } from '../scripts/docs-site/image-manifest.mjs';

const shot = (name, bytes = 1) => ({ name, width: 1280, height: 720, deviceScaleFactor: 1, bytes, sha256: 'a', generatedAt: '2026-12-20T00:00:00.000Z' });
const image = (name, bytes = 1) => ({ name, width: 96, height: 64, bytes, sha256: 'b', generatedAt: '2026-12-25T00:00:00.000Z' });
const entry = (name, bytes) => ({ ...shot('x'), ...image(name, bytes), source: 'blog' });

test('new screenshots replace the old ones and keep blog images', () => {
  const current = [shot('old'), entry('blog-a'), shot('same', 1), entry('blog-b')];
  assert.deepEqual(withScreenshots(current, [shot('same', 2), shot('new')]), [shot('same', 2), shot('new'), entry('blog-a'), entry('blog-b')]);
  assert.deepEqual(withScreenshots([], [shot('new')]), [shot('new')]);
});

test('images of a post are added at the end with the fields of a screenshot', () => {
  const added = withPostImages([shot('old'), entry('blog-a')], [image('blog-b')]);
  assert.deepEqual(added, [shot('old'), entry('blog-a'), entry('blog-b')]);
  assert.deepEqual(Object.keys(added[2]), [...Object.keys(shot('x')), 'source']);
});

test('an entry left by an interrupted export is replaced, not doubled', () => {
  assert.deepEqual(withPostImages([shot('old'), entry('blog-a', 1)], [image('blog-a', 2)]), [shot('old'), entry('blog-a', 2)]);
});

test('one name cannot belong to both kinds', () => {
  assert.throws(() => withScreenshots([entry('todo-tree')], [shot('todo-tree')]), /todo-tree/);
  assert.throws(() => withPostImages([shot('todo-tree')], [image('todo-tree')]), /todo-tree/);
});

test('adding and removing a post gives back the same bytes of the committed manifest', () => {
  const raw = fs.readFileSync(new URL('../website/docs/img/manifest.json', import.meta.url), 'utf8');
  const added = JSON.parse(formatManifest(withPostImages(JSON.parse(raw), [image('blog-test')])));
  assert.equal(formatManifest(added.filter(item => item.name !== 'blog-test')), raw);
});
