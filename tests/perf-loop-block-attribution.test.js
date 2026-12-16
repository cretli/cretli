import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { performance } from 'node:perf_hooks';
import { createLoopBlocks, loopBlocks, performanceMiddleware, startLoopBlockAttribution, withPerformanceContext } from '../lib/server-health/loop-blocks.js';
const spin = ms => { const end = performance.now() + ms; while (performance.now() < end) { /* Synthetic synchronous load. */ } };

test('real route blocks retain pattern and count 1.2 second incidents once', async () => {
  startLoopBlockAttribution();
  const app = express(); app.use(performanceMiddleware);
  app.get('/known/:id', (req, res) => { spin(req.params.id === 'short' ? 300 : 1200); res.end(); });
  app.get('/async/:id', async (_req, res) => { await new Promise(resolve => setImmediate(resolve)); spin(300); res.end(); });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    withPerformanceContext('backup sync', () => spin(220));
    assert.ok(loopBlocks.snapshot().recent.some(b => b.attribution === 'backup sync'));
    const before = loopBlocks.snapshot().incidents;
    await (await fetch(`${base}/known/short`)).text();
    let blocks = loopBlocks.snapshot().recent;
    assert.ok(blocks.some(b => b.attribution === 'GET /known/:id' && b.durationMs >= 300));
    await (await fetch(`${base}/known/long`)).text();
    assert.equal(loopBlocks.snapshot().incidents, before + 1);
    await (await fetch(`${base}/async/123`)).text();
    blocks = loopBlocks.snapshot().recent;
    assert.ok(blocks.some(b => b.attribution === 'GET /async/:id' && b.durationMs >= 300));
    await withPerformanceContext('janitor', () => new Promise(resolve => setImmediate(() => { spin(220); resolve(); })));
    assert.ok(loopBlocks.snapshot().recent.some(b => b.attribution === 'janitor'));
    await new Promise(resolve => setTimeout(resolve, 70));
    await withPerformanceContext('retention microtasks', async () => {
      for (let i = 0; i < 4; i++) { await Promise.resolve(); spin(100); }
    });
    await new Promise(resolve => setTimeout(resolve, 70));
    assert.ok(loopBlocks.snapshot().recent.some(b => b.attribution === 'retention microtasks' && b.durationMs > 300));
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('ring holds 200 blocks and watchdog stack attaches without another incident', () => {
  const h = createLoopBlocks(); h.record(200);
  assert.equal(h.snapshot().recent.length, 0);
  for (let i = 0; i < 210; i++) h.record(1200, 'backup', null, i * 2000);
  assert.equal(h.snapshot().recent.length, 200); assert.equal(h.snapshot().incidents, 210);
  h.attachStack(418000, { top: ['profile'] });
  assert.deepEqual(h.snapshot().recent.at(-1).stack, { top: ['profile'] });
  assert.equal(h.snapshot().incidents, 210);
  const gaps = createLoopBlocks();
  gaps.record(300, 'route', null, 1000);
  gaps.recordGap(1200, 'route', 2000, 0);
  assert.equal(gaps.snapshot().recent.length, 1);
  assert.equal(gaps.snapshot().incidents, 1);
});
