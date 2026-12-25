import { removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { registerSettingsRoutes } from '../lib/routes/settings-routes.js';
import { appendChatTitleHistory } from '../lib/persist/chat-title-history-persist.js';
import { recordOllamaCall } from '../lib/ollama-diagnostics.js';

test.after(removeIsolatedDataDir);

test('quality endpoint returns only aggregate numbers and disables caching', () => {
  let handler;
  registerSettingsRoutes({
    get(path, fn) { if (path === '/api/settings/ai-quality') handler = fn; },
    patch() {}, post() {}, put() {}, delete() {},
  }, {});
  appendChatTitleHistory('example', { source: 'auto', title: 'Search' });
  appendChatTitleHistory('example', { source: 'manual', title: 'File search' });
  recordOllamaCall('model', 120);
  let body;
  handler({}, {
    set(name, value) {
      assert.equal(name, 'Cache-Control');
      assert.equal(value, 'no-store');
      return this;
    },
    json(value) { body = value; },
  });
  assert.deepEqual(body, { quickReplies: [], modeStats: [], lastPair: null, titles: { automatic: 1, corrected: 1 }, ollama: { successful: 1, averageMs: 120 } });
});

test('learning snapshots require a human owner session before processing input', () => {
  let exchange;
  registerSettingsRoutes({
    get() {}, patch() {}, put() {}, delete() {},
    post(path, handler) { if (path === '/api/settings/quick-reply-learning') exchange = handler; },
  }, {});
  for (const headers of [{}, { authorization: 'Bearer example' }]) {
    const response = {
      set(name, value) { assert.equal(name, 'Cache-Control'); assert.equal(value, 'no-store'); return this; },
      status(code) { assert.equal(code, 403); return this; },
      json(body) { return body; },
    };
    assert.deepEqual(exchange({ headers }, response), { ok: false });
  }
});
