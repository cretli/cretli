import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReportData, renderHtml, jsonForScript } from '../scripts/repo-map/report.mjs';

const chunk = (i, text) => ({ id: `c${i}`, root: '/r', path: `m/f${i}.js`, module: 'r:m', kind: 'function', name: `f${i}`, startLine: 1, endLine: 9, text });

function sample() {
  const chunks = [chunk(0, 'const a = "</script><script>alert(1)</script>";'), chunk(1, 'function b() {}'), chunk(2, 'never referenced')];
  const analysis = { pairs: [{ a: 0, b: 1, sim: 0.97 }], clusters: [], outliers: [] };
  const meta = { name: 'fixture', complete: true, chunksExpected: 3, chunksEmbedded: 3, provider: 'fake', projection: 'pca', generatedAt: '2026-11-30' };
  return buildReportData({ chunks, analysis, points: [[0, 0], [1, 1], [2, 0.5]], meta });
}

test('report data keeps text only for referenced chunks and has the agreed keys', () => {
  const data = sample();
  for (const key of ['exact', 'chunks', 'pairs', 'clusters', 'outliers', 'points', 'meta']) assert.ok(key in data, key);
  assert.ok('text' in data.chunks[0]);
  assert.ok(!('text' in data.chunks[2]));
});

test('report HTML is self-contained and embeds code safely', () => {
  const data = sample();
  const html = renderHtml(data);
  assert.doesNotMatch(html, /(src|href)\s*=\s*["']?https?:\/\//i);
  assert.doesNotMatch(html, /<link\b/i);
  // Exactly the two script tags the template owns; embedded code cannot close them.
  assert.equal(html.match(/<\/script>/g).length, 2);
  const json = html.match(/<script type="application\/json" id="repo-map-data">([\s\S]*?)<\/script>/)[1];
  const parsed = JSON.parse(json);
  assert.deepEqual(Object.keys(parsed).sort(), ['chunks', 'clusters', 'exact', 'meta', 'outliers', 'pairs', 'points']);
  assert.equal(parsed.chunks[0].text, data.chunks[0].text);
});

test('jsonForScript escapes <, U+2028 and U+2029', () => {
  const out = jsonForScript({ s: '</script>\u2028\u2029' });
  assert.ok(!out.includes('<'));
  assert.ok(!out.includes('\u2028'));
  assert.deepEqual(JSON.parse(out), { s: '</script>\u2028\u2029' });
});
