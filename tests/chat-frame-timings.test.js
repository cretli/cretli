import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { installPerfProbe, probeEnd, resetPerfProbe } from '../app_front/lib/perfProbe.js';

test('rolling chat timings stay bounded beyond the timeline limit and reset with the probe', () => {
  const target = {};
  installPerfProbe(target);
  const api = target.__cretliPerf;
  resetPerfProbe();
  const original = globalThis.performance;
  try {
    globalThis.performance = { now: () => 1000, measure() {} };
    for (let ms = 1; ms <= 600; ms++) {
      probeEnd({ name: 'chat.history.returnFrame', start: 1000 - ms });
    }
    probeEnd({ name: 'todo.fetch', start: 0 });
    assert.deepEqual(api.chatTimings, [{ name: 'chat.history.returnFrame', count: 100, p50Ms: 550, p95Ms: 595 }]);
    assert.equal(api.totalSyncMs, 0);
    api.reset();
    assert.deepEqual(api.chatTimings, []);
  } finally {
    globalThis.performance = original;
  }
});

test('concurrent quick replies share a GET only for identical generation options', async () => {
  const { getChatQuickReplySuggestions } = await import('../app_front/core/api/index.js');
  const original = globalThis.fetch;
  const paths = [];
  try {
    globalThis.fetch = async (url) => {
      paths.push(String(url));
      return Response.json({ ok: true, suggestions: [] });
    };
    const results = await Promise.all([
      getChatQuickReplySuggestions('example'),
      getChatQuickReplySuggestions('example'),
      getChatQuickReplySuggestions('example', { generate: false }),
    ]);
    assert.ok(results.every(row => row.ok));
    assert.deepEqual(paths, ['/api/chats/example/quick-replies', '/api/chats/example/quick-replies?generate=0']);
    await getChatQuickReplySuggestions('example');
    assert.equal(paths.length, 3);
  } finally {
    globalThis.fetch = original;
  }
});
