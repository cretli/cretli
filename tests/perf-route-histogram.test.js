import express from 'express';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { createRouteHistogram, normalizeRoute } from '../lib/server-health/route-histogram.js';

test('normalized keys, log2 quantiles, errors, route cap and window expiration', () => {
  let t = 0;
  const h = createRouteHistogram({ maxRoutes: 2, now: () => t });
  assert.equal(normalizeRoute('get', '/api/chats/123/550e8400-e29b-41d4-a716-446655440000?secret=x'), 'GET /api/chats/:id/:id');
  for (let i = 1; i <= 100; i++) h.record('GET /api/health', i, i > 95 ? 503 : 200);
  h.record('GET /b', 20); h.record('GET /c', 30); h.record('GET /d', 40);
  assert.equal(h.routeCount, 3);
  let rows = h.snapshot();
  const r = rows.find(r => r.route === 'GET /api/health');
  for (const w of Object.values(r.windows)) {
    assert.equal(w.count, 100); assert.equal(w.p50, 64); assert.equal(w.p95, 100);
    assert.equal(w.p99, 100); assert.equal(w.max, 100); assert.equal(w.errors5xx, 5);
  }
  assert.equal(rows.find(r => r.route === 'other').windows['1m'].count, 2);
  t = 60_001;
  rows = h.snapshot();
  assert.equal(rows[0].windows['1m'].count, 0);
  assert.equal(rows[0].windows['5m'].count, 100);
  t = 86_400_001;
  assert.equal(h.snapshot()[0].windows['24h'].count, 0);
});

test('one million records remain fixed in memory and cost at most 5 microseconds each', () => {
  let t = 0;
  const h = createRouteHistogram({ now: () => t });
  // Fill all time slots, including the longest window, before measuring churn.
  for (let i = 0; i < 86_400; i++) { t = i * 1000; h.record('GET /bench', 10); }
  const bytes = h.allocatedBytes;
  const start = performance.now();
  for (let i = 0; i < 1_000_000; i++) { t += 1000; h.record('GET /bench', 10); }
  const us = (performance.now() - start) * 1000 / 1_000_000;
  assert.equal(h.allocatedBytes, bytes);
  assert.equal(bytes, 4 * 60 * 32 * 8);
  assert.equal(h.routeCount, 1);
  assert.ok(us <= 5, `${us.toFixed(3)} µs per record`);
  console.log(`histogram: ${us.toFixed(3)} µs/record; ${bytes} fixed bucket bytes`);
});


test('production observer measures matched patterns, methods, 5xx and long polls', async () => {
  const h = createRouteHistogram();
  const app = express(); app.use(h.middleware());
  app.get('/api/items/:id', (_req, res) => res.status(503).end());
  app.post('/mcp', (_req, res) => res.end());
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await (await fetch(`${base}/api/items/123?secret=hidden`)).text();
    await (await fetch(`${base}/mcp`, { method: 'POST' })).text();
    await (await fetch(`${base}/unknown-id`)).text();
    const rows = h.snapshot();
    assert.equal(rows.find(r => r.route === 'GET /api/items/:id').windows['1m'].errors5xx, 1);
    assert.equal(rows.find(r => r.route === 'POST /mcp').interactive, false);
    assert.ok(rows.some(r => r.route === 'GET /unmatched'));
    assert.equal(rows.some(r => r.route.includes('secret') || r.route.includes('123')), false);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
