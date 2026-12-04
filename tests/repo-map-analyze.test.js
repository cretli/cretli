import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze, scanNeighbours, findOutliers } from '../scripts/repo-map/analyze.mjs';
import { pca2 } from '../scripts/repo-map/project.mjs';

const mk = (id, path, module, lines = 10) => ({ id, path, module, startLine: 1, endLine: lines });

/** Unit vector at angle theta in the plane spanned by axes a and b of a dims-dimensional space. */
function vecAt(theta, a, b, dims = 8) {
  const v = new Float32Array(dims);
  v[a] = Math.cos(theta);
  v[b] = Math.sin(theta);
  return v;
}

test('pairs: cross-file duplicates found, same-file duplicates ignored, tiny chunks filtered', () => {
  const chunks = [mk('a', 'm/a.js', 'r:m'), mk('b', 'n/b.js', 'r:n'), mk('c', 'm/a.js', 'r:m'), mk('d', 'x/d.js', 'r:x', 2), mk('e', 'y/e.js', 'r:y', 2)];
  const base = vecAt(0, 0, 1);
  const vectors = [base, vecAt(0.05, 0, 1), vecAt(0.01, 0, 1), vecAt(0, 2, 3), vecAt(0.02, 2, 3)];
  const { pairs } = analyze(chunks, vectors);
  const keys = pairs.map((p) => `${chunks[p.a].id}-${chunks[p.b].id}`);
  assert.ok(keys.includes('a-b'));
  assert.ok(keys.includes('b-c'));
  assert.ok(!keys.includes('a-c'), 'same file pair must be ignored');
  assert.ok(!keys.includes('d-e'), 'both chunks shorter than 5 lines');
  assert.ok(pairs.every((p, i) => i === 0 || pairs[i - 1].sim >= p.sim));
});

test('clusters: a group of 3 similar chunks from 2+ files is detected, isolated chunks are not', () => {
  const chunks = [mk('a', 'p/a.js', 'r:p'), mk('b', 'q/b.js', 'r:q'), mk('c', 's/c.js', 'r:s'), mk('z', 't/z.js', 'r:t')];
  const vectors = [vecAt(0, 0, 1), vecAt(0.1, 0, 1), vecAt(0.2, 0, 1), vecAt(0, 4, 5)];
  const { clusters } = analyze(chunks, vectors);
  assert.equal(clusters.length, 1);
  assert.deepEqual(clusters[0].members, [0, 1, 2]);
  assert.equal(clusters[0].files, 3);
});

test('outliers follow s_out >= 0.85 and s_out - s_in >= 0.10', () => {
  // o: own module mate at cos(0.7)=0.765, foreign chunk at cos(0.2)=0.980 -> gap 0.215 (outlier)
  // p: own mate cos(0.25)=0.969, foreign cos(0.15)=0.989 -> gap 0.02 (not an outlier)
  const chunks = [
    mk('o', 'mod1/o.js', 'r:mod1'), mk('o-mate', 'mod1/mate.js', 'r:mod1'), mk('foreign', 'mod2/f.js', 'r:mod2'),
    mk('p', 'mod3/p.js', 'r:mod3'), mk('p-mate', 'mod3/mate.js', 'r:mod3'), mk('p-foreign', 'mod4/f.js', 'r:mod4'),
  ];
  const vectors = [
    vecAt(0, 0, 1), vecAt(0.7, 0, 1), vecAt(0.2, 0, 1),
    vecAt(0, 2, 3), vecAt(-0.25, 2, 3), vecAt(0.15, 2, 3),
  ];
  const scan = scanNeighbours(chunks, vectors);
  const outliers = findOutliers(chunks, scan);
  const ids = outliers.map((o) => chunks[o.i].id);
  assert.ok(ids.includes('o'));
  assert.ok(!ids.includes('p'));
  const o = outliers.find((x) => chunks[x.i].id === 'o');
  assert.equal(chunks[o.nearest].id, 'foreign');
  // Boundary: gap exactly 0.05 is below the 0.10 rule.
  const boundary = findOutliers(chunks, { sIn: Float32Array.of(0.85), sOut: Float32Array.of(0.9), outIdx: Int32Array.of(-1) });
  assert.equal(boundary.length, 0);
});

test('s_in is exact even when more than top-k neighbours come from other modules', () => {
  // 12 foreign chunks are closer than the module mate; s_in must still see the mate.
  const chunks = [mk('c', 'home/c.js', 'r:home'), mk('mate', 'home/mate.js', 'r:home')];
  const vectors = [vecAt(0, 0, 1), vecAt(0.5, 0, 1)];
  for (let i = 0; i < 12; i += 1) {
    chunks.push(mk(`f${i}`, `far${i}/f.js`, `r:far${i}`));
    vectors.push(vecAt(0.01 * (i + 1), 0, 1));
  }
  const scan = scanNeighbours(chunks, vectors, { topK: 10 });
  assert.ok(Math.abs(scan.sIn[0] - Math.cos(0.5)) < 1e-5);
  assert.equal(scan.neighbours[0].length, 10);
  assert.ok(scan.neighbours[0].every(({ j }) => chunks[j].module !== 'r:home'));
});

test('block size does not change results', () => {
  const chunks = [];
  const vectors = [];
  for (let i = 0; i < 40; i += 1) {
    chunks.push(mk(`c${i}`, `m${i % 5}/f${i}.js`, `r:m${i % 5}`));
    vectors.push(vecAt(i * 0.07, i % 3, 3 + (i % 4)));
  }
  const small = analyze(chunks, vectors, { blockSize: 2, dupThreshold: 0.9 });
  const big = analyze(chunks, vectors, { blockSize: 1024, dupThreshold: 0.9 });
  assert.deepEqual(small, big);
});

test('PCA projection is deterministic and separates two groups along axis 1', () => {
  const vectors = [];
  for (let i = 0; i < 10; i += 1) vectors.push(vecAt(0.01 * i, 0, 1));
  for (let i = 0; i < 10; i += 1) vectors.push(vecAt(0.01 * i, 4, 5));
  const first = pca2(vectors);
  const second = pca2(vectors);
  assert.deepEqual(first, second);
  const left = first.slice(0, 10).map((p) => p[0]);
  const right = first.slice(10).map((p) => p[0]);
  assert.ok(Math.max(...left) < Math.min(...right) || Math.max(...right) < Math.min(...left));
  assert.ok(Math.sign(left[0]) !== Math.sign(right[0]));
});

test('identical chunks go to exact groups, not to pairs', () => {
  const chunks = [
    { ...mk('a', 'm/a.js', 'r:m'), hash: 'same' },
    { ...mk('b', 'n/b.js', 'r:n'), hash: 'same' },
    { ...mk('c', 'o/c.js', 'r:o'), hash: 'other' },
  ];
  const vectors = [vecAt(0, 0, 1), vecAt(0, 0, 1), vecAt(0.05, 0, 1)];
  const { exact, pairs } = analyze(chunks, vectors);
  assert.equal(exact.length, 1);
  assert.deepEqual(exact[0].members, [0, 1]);
  assert.equal(exact[0].redundantLines, 10);
  const keys = pairs.map((p) => `${chunks[p.a].id}-${chunks[p.b].id}`);
  assert.ok(!keys.includes('a-b'));
  assert.ok(keys.includes('a-c') && keys.includes('b-c'));
});

test('identical copies do not crowd rewritten near-duplicates out of top-k', () => {
  // 12 identical copies of one chunk plus one rewritten variant; with topK=10 the variant must still pair.
  const chunks = [];
  const vectors = [];
  for (let i = 0; i < 12; i += 1) {
    chunks.push({ ...mk(`copy${i}`, `m${i}/copy.js`, `r:m${i}`), hash: 'same' });
    vectors.push(vecAt(0, 0, 1));
  }
  chunks.push({ ...mk('rewritten', 'z/rewritten.js', 'r:z'), hash: 'different' });
  vectors.push(vecAt(0.2, 0, 1));
  const { pairs, exact } = analyze(chunks, vectors, { topK: 10 });
  assert.equal(exact.length, 1);
  assert.equal(exact[0].members.length, 12);
  assert.ok(pairs.some((p) => chunks[p.a].id === 'copy0' && chunks[p.b].id === 'rewritten'));
  assert.ok(pairs.every((p) => chunks[p.a].hash !== chunks[p.b].hash));
});
