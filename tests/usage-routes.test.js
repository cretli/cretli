import { recordHarnessContextSample } from '../lib/usage/harness-context-telemetry.ts';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import test from 'node:test';
import { registerUsageRoutes } from '../lib/routes/usage-routes.js';
import { noteHarnessPlanLimit } from '../lib/usage/harness-health.ts';
import { noteHarnessUsageLimit } from '../lib/harness-usage-limits.js';
import { recordUsage } from '../lib/usage/usage-ledger.ts';

function createFakeApp() {
  /** @type {Map<string, Function>} */
  const routes = new Map();
  return {
    get: (route, handler) => routes.set(`GET ${route}`, handler),
    post: (route, handler) => routes.set(`POST ${route}`, handler),
    routes,
  };
}

function createFakeResponse() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(payload) {
      res.body = payload;
      return res;
    },
  };
  return res;
}

/**
 * @param {string} method
 * @param {string} path
 * @param {{ body?: object, query?: object, dataDir: string }} input
 */
async function callRoute(method, path, input) {
  const app = createFakeApp();
  registerUsageRoutes(app, { dataDir: input.dataDir, planLimitRefreshers: [], readCodexPlanLimits: async () => ({ available: false, reason: 'api-key' }) });
  const handler = app.routes.get(`${method} ${path}`);
  assert.ok(handler, `${method} ${path} must be registered`);
  const res = createFakeResponse();
  await handler({ body: input.body || {}, query: input.query || {} }, res);
  return res;
}

test('empty ledger summary is zero', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'cretli-usage-api-'));
  const actual = await callRoute('GET', '/api/usage/summary', { dataDir });
  assert.equal(actual.statusCode, 200);
  assert.equal(actual.body.ok, true);
  assert.equal(actual.body.summary.totalUsd, 0);
});

test('client realtime usage is priced on the server', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'cretli-usage-api-'));
  const actual = await callRoute('POST', '/api/usage/events', {
    dataDir,
    body: {
      provider: 'openai',
      feature: 'voice-live',
      model: 'gpt-realtime-2.1',
      usage: {
        input_token_details: { audio_tokens: 1_000_000, text_tokens: 0, cached_tokens: 0 },
        output_token_details: { audio_tokens: 0, text_tokens: 0 },
      },
    },
  });
  assert.equal(actual.body.ok, true);
  assert.equal(actual.body.event.usd, 32);
  assert.equal(actual.body.event.source, undefined);
});

test('rejects a client-supplied usd', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'cretli-usage-api-'));
  const actual = await callRoute('POST', '/api/usage/events', {
    dataDir,
    body: { provider: 'openai', usd: 999, usage: {} },
  });
  assert.equal(actual.statusCode, 400);
});

test('rejects a missing provider', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'cretli-usage-api-'));
  const actual = await callRoute('POST', '/api/usage/events', {
    dataDir,
    body: { usage: {} },
  });
  assert.equal(actual.statusCode, 400);
});

test('summary enforces the 92-day range and validates dates', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'cretli-usage-api-'));
  const tooLong = await callRoute('GET', '/api/usage/summary', {
    dataDir,
    query: { from: '2025-01-01', to: '2026-12-31' },
  });
  assert.equal(tooLong.statusCode, 400);

  const badDate = await callRoute('GET', '/api/usage/summary', {
    dataDir,
    query: { from: '2026-02-31', to: '2026-03-01' },
  });
  assert.equal(badDate.statusCode, 400);

  const ok = await callRoute('GET', '/api/usage/summary', {
    dataDir,
    query: { from: '2026-08-01', to: '2026-08-28' },
  });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body.from, '2026-08-01');
  assert.equal(ok.body.to, '2026-08-28');
});

test('claude subscription usage stays unpriced in the summary', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'cretli-usage-api-'));
  recordUsage(
    {
      provider: 'other',
      harness: 'claude',
      feature: 'chat',
      model: 'claude-sonnet-4-5',
      billingMode: 'subscription',
      tokens: { textInput: 1000 },
      at: '2026-08-28T10:00:00.000Z',
    },
    { dataDir }
  );
  const actual = await callRoute('GET', '/api/usage/summary', {
    dataDir,
    query: { from: '2026-08-28', to: '2026-08-28' },
  });
  assert.equal(actual.statusCode, 200);
  assert.equal(actual.body.summary.totalUsd, 0);
  assert.equal(actual.body.summary.unpricedEvents, 1);
});

test('summary keeps legacy keys and adds harness/model/role groups', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'cretli-usage-api-'));
  recordUsage(
    {
      provider: 'cursor',
      feature: 'chat',
      harness: 'sdk',
      role: 'implement',
      model: 'composer-2',
      tokens: { textInput: 1000 },
      at: '2026-08-28T10:00:00.000Z',
    },
    { dataDir }
  );
  recordUsage(
    {
      provider: 'cursor',
      feature: 'chat',
      harness: 'sdk',
      role: 'implement',
      model: 'composer-2',
      eventType: 'run',
      outcome: 'ok',
      latencyMs: 120,
      at: '2026-08-28T10:05:00.000Z',
    },
    { dataDir }
  );
  const actual = await callRoute('GET', '/api/usage/summary', {
    dataDir,
    query: { from: '2026-08-28', to: '2026-08-28' },
  });
  assert.equal(actual.statusCode, 200);
  const summary = actual.body.summary;
  assert.equal(summary.byProvider.cursor.events, 1);
  assert.equal(summary.byHarness.sdk.events, 1);
  assert.equal(summary.byHarness.sdk.runs, 1);
  assert.equal(summary.byModel['composer-2'].tokens.textInput, 1000);
  assert.equal(summary.byRole.implement.runs, 1);
  assert.equal(summary.runs, 1);
  assert.equal(summary.successRate, 1);
  assert.equal(summary.p50LatencyMs, 120);
});

test('timeseries endpoint groups by day/model and validates params', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'cretli-usage-api-'));
  recordUsage(
    { provider: 'google', feature: 'voice-live', model: 'gemini', tokens: { audioInput: 1_000_000 }, at: '2026-08-28T10:00:00.000Z' },
    { dataDir }
  );
  recordUsage(
    { provider: 'google', feature: 'voice-live', model: 'gemini', tokens: { audioInput: 1_000_000 }, at: '2026-08-29T11:00:00.000Z' },
    { dataDir }
  );
  const actual = await callRoute('GET', '/api/usage/timeseries', {
    dataDir,
    query: { from: '2026-08-28', to: '2026-08-29', bucket: 'day', groupBy: 'model', metric: 'tokens' },
  });
  assert.equal(actual.statusCode, 200);
  assert.deepEqual(actual.body.buckets, ['2026-08-28', '2026-08-29']);
  assert.deepEqual(actual.body.series, [{ group: 'gemini', values: [1_000_000, 1_000_000] }]);

  const badBucket = await callRoute('GET', '/api/usage/timeseries', {
    dataDir,
    query: { from: '2026-08-28', to: '2026-08-29', bucket: 'minute' },
  });
  assert.equal(badBucket.statusCode, 400);

  const badGroup = await callRoute('GET', '/api/usage/timeseries', {
    dataDir,
    query: { from: '2026-08-28', to: '2026-08-29', groupBy: 'provider' },
  });
  assert.equal(badGroup.statusCode, 400);

  const badMetric = await callRoute('GET', '/api/usage/timeseries', {
    dataDir,
    query: { from: '2026-08-28', to: '2026-08-29', metric: 'latency' },
  });
  assert.equal(badMetric.statusCode, 400);

  const tooLong = await callRoute('GET', '/api/usage/timeseries', {
    dataDir,
    query: { from: '2026-01-01', to: '2026-12-31' },
  });
  assert.equal(tooLong.statusCode, 400);

  const reversed = await callRoute('GET', '/api/usage/timeseries', {
    dataDir,
    query: { from: '2026-08-29', to: '2026-08-28' },
  });
  assert.equal(reversed.statusCode, 400);

  const badDate = await callRoute('GET', '/api/usage/timeseries', {
    dataDir,
    query: { from: '2026-02-31', to: '2026-03-01' },
  });
  assert.equal(badDate.statusCode, 400);
});

test('models endpoint ranks by tokens and rejects unknown metrics', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'cretli-usage-api-'));
  recordUsage(
    { provider: 'cursor', harness: 'sdk', feature: 'chat', model: 'composer-2', tokens: { textInput: 500 }, at: '2026-08-28T10:00:00.000Z' },
    { dataDir }
  );
  recordUsage(
    { provider: 'openai', harness: 'codex', feature: 'chat', model: 'gpt-5-codex', tokens: { textInput: 100, textOutput: 50 }, at: '2026-08-28T11:00:00.000Z' },
    { dataDir }
  );
  const actual = await callRoute('GET', '/api/usage/models', {
    dataDir,
    query: { from: '2026-08-28', to: '2026-08-28' },
  });
  assert.equal(actual.statusCode, 200);
  assert.equal(actual.body.metric, 'tokens');
  assert.deepEqual(actual.body.models.map((row) => row.model), ['composer-2', 'gpt-5-codex']);
  assert.equal(actual.body.models[0].totalTokens, 500);
  assert.equal(actual.body.models[1].totalTokens, 150);

  const byUsd = await callRoute('GET', '/api/usage/models', {
    dataDir,
    query: { from: '2026-08-28', to: '2026-08-28', metric: 'usd' },
  });
  assert.equal(byUsd.statusCode, 200);

  const bad = await callRoute('GET', '/api/usage/models', {
    dataDir,
    query: { from: '2026-08-28', to: '2026-08-28', metric: 'latency' },
  });
  assert.equal(bad.statusCode, 400);
});

test('models endpoint exposes dominant harness and per-row p95 latency', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'cretli-usage-api-'));
  recordUsage(
    { provider: 'other', harness: 'claude', feature: 'chat', model: 'claude-sonnet-4-5', tokens: { textInput: 100 }, at: '2026-08-28T10:00:00.000Z' },
    { dataDir }
  );
  recordUsage(
    { provider: 'other', harness: 'claude', feature: 'chat', model: 'claude-sonnet-4-5', eventType: 'run', outcome: 'ok', latencyMs: 420, at: '2026-08-28T10:01:00.000Z' },
    { dataDir }
  );
  recordUsage(
    { provider: 'cursor', harness: 'sdk', feature: 'chat', model: 'composer-2', tokens: { textInput: 50 }, at: '2026-08-28T10:02:00.000Z' },
    { dataDir }
  );
  const actual = await callRoute('GET', '/api/usage/models', {
    dataDir,
    query: { from: '2026-08-28', to: '2026-08-28' },
  });
  assert.equal(actual.statusCode, 200);
  const claude = actual.body.models.find((row) => row.model === 'claude-sonnet-4-5');
  assert.equal(claude.harness, 'claude');
  assert.deepEqual(claude.harnesses, ['claude']);
  assert.equal(claude.p95LatencyMs, 420);
  assert.equal(claude.p50LatencyMs, 420);
  const composer = actual.body.models.find((row) => row.model === 'composer-2');
  assert.equal(composer.harness, 'sdk');
  assert.equal(composer.p95LatencyMs, null);
});

test('timeseries endpoint fills the requested range with empty buckets', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'cretli-usage-api-'));
  recordUsage(
    { provider: 'google', feature: 'voice-live', model: 'gemini', tokens: { audioInput: 1_000_000 }, at: '2026-08-28T10:00:00.000Z' },
    { dataDir }
  );
  recordUsage(
    { provider: 'google', feature: 'voice-live', model: 'gemini', tokens: { audioInput: 1_000_000 }, at: '2026-08-31T11:00:00.000Z' },
    { dataDir }
  );
  const actual = await callRoute('GET', '/api/usage/timeseries', {
    dataDir,
    query: { from: '2026-08-28', to: '2026-08-31', bucket: 'day', groupBy: 'model', metric: 'tokens' },
  });
  assert.equal(actual.statusCode, 200);
  assert.deepEqual(actual.body.buckets, ['2026-08-28', '2026-08-29', '2026-08-30', '2026-08-31']);
  assert.deepEqual(actual.body.series, [{ group: 'gemini', values: [1_000_000, 0, 0, 1_000_000] }]);
});


test('plan state is independent of ledger range and strips raw lockout messages', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'cretli-plan-api-'));
  noteHarnessPlanLimit({ harness: 'qwen', rateLimitType: 'session', utilization: 75, dataDir });
  noteHarnessUsageLimit({ harness: 'codex', model: 'model', message: 'session limit secret text', dataDir });
  const actual = await callRoute('GET', '/api/usage/plan-limits', { dataDir, query: { from: 'invalid' } });
  assert.equal(actual.body.ok, true);
  assert.equal(actual.body.planLimits[0].remainingPercent, 25);
  assert.equal(actual.body.lockouts[0].harness, 'codex');
  assert.equal('message' in actual.body.lockouts[0], false);
  assert.equal(JSON.stringify(actual.body).includes('secret text'), false);
});


test('plan state rejects widget and integration callers', () => {
  const app = createFakeApp();
  registerUsageRoutes(app);
  for (const req of [{ widgetAccess: {} }, { mcpIntegration: {} }]) {
    const res = createFakeResponse();
    app.routes.get('GET /api/usage/plan-limits')(req, res);
    assert.equal(res.statusCode, 403);
  }
});


test('plan state awaits Codex quota reads and exposes metadata', async () => {
  const app = createFakeApp();
  const dataDir = mkdtempSync(path.join(tmpdir(), 'cretli-plan-codex-api-'));
  const codex = { available: true, resetCreditsAvailable: 1, credits: { balance: '0' } };
  let called = false;
  registerUsageRoutes(app, { dataDir, planLimitRefreshers: [], readCodexPlanLimits: async (options) => {
    assert.equal(options.dataDir, dataDir);
    await Promise.resolve();
    called = true;
    return codex;
  } });
  const res = createFakeResponse();
  await app.routes.get('GET /api/usage/plan-limits')({}, res);
  assert.equal(called, true);
  assert.deepEqual(res.body.codex, codex);
});


test('plan state runs plan-limit refreshers before reading stored windows', async () => {
  const app = createFakeApp();
  const dataDir = mkdtempSync(path.join(tmpdir(), 'cretli-plan-refresh-api-'));
  registerUsageRoutes(app, {
    dataDir,
    readCodexPlanLimits: async () => ({ available: false, reason: 'api-key' }),
    planLimitRefreshers: [async (options) => {
      noteHarnessPlanLimit({ harness: 'qwen', rateLimitType: 'seven_day', utilization: 13, dataDir: options.dataDir });
    }],
  });
  const res = createFakeResponse();
  await app.routes.get('GET /api/usage/plan-limits')({}, res);
  const row = res.body.planLimits.find((r) => r.harness === 'qwen');
  assert.equal(row.remainingPercent, 87);
});


test('plan-limits lockouts scope never starts a Codex read', async () => {
  const app = createFakeApp();
  const dataDir = mkdtempSync(path.join(tmpdir(), 'cretli-plan-lockouts-api-'));
  registerUsageRoutes(app, { dataDir, readCodexPlanLimits: async () => assert.fail('Codex must not be read') });
  const res = createFakeResponse();
  await app.routes.get('GET /api/usage/plan-limits')({ query: { scope: 'lockouts' } }, res);
  assert.deepEqual(res.body, { ok: true, lockouts: [] });
});

test('shared context sample API filters by harness/chat and keeps billing tokens independent', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'cretli-context-api-'));
  recordHarnessContextSample({ dataDir, harness: 'codex', room: { chatId: 'context-chat', _runId: 'context-run' }, event: { observedAt: new Date().toISOString(), usage: { inputTokens: 1000, outputTokens: 100, totalTokens: 1100, cacheReadTokens: 800 }, contextWindowTokens: 10000 } });
  const response = await callRoute('GET', '/api/usage/context-samples', { dataDir, query: { harness: 'codex', chatId: 'context-chat' } });
  assert.equal(response.body.samples.length, 1);
  assert.equal(response.body.samples[0].cacheReadTokens, 800);
  const other = await callRoute('GET', '/api/usage/context-samples', { dataDir, query: { harness: 'qwen' } });
  assert.equal(other.body.samples.length, 0);
  const invalid = await callRoute('GET', '/api/usage/context-samples', { dataDir, query: { from: 'invalid' } });
  assert.equal(invalid.statusCode, 400);
});

test('context-cache-series exposes the cache regression signal', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'cretli-regression-api-'));
  const base = Date.now() - 10 * 60 * 1000;
  const record = (step, cacheReadTokens) => recordHarnessContextSample({
    dataDir, harness: 'codex', room: { chatId: 'reg-chat', _runId: 'reg-run' },
    event: { observedAt: new Date(base + step * 60 * 1000).toISOString(), usage: { inputTokens: 10000, outputTokens: 100, totalTokens: 10100, cacheReadTokens }, contextWindowTokens: 100000 },
  });
  record(0, 9000);
  record(1, 9000);
  const warm = await callRoute('GET', '/api/usage/context-cache-series', { dataDir, query: { chatId: 'reg-chat' } });
  assert.equal(warm.body.regression.status, 'ok');
  record(2, 0);
  const lost = await callRoute('GET', '/api/usage/context-cache-series', { dataDir, query: { chatId: 'reg-chat' } });
  assert.equal(lost.body.regression.status, 'regression');
  const empty = await callRoute('GET', '/api/usage/context-cache-series', { dataDir, query: { chatId: 'nobody' } });
  assert.equal(empty.body.regression.status, 'insufficient_data');
});

test('shared context sample API rejects restricted callers before reading the store', async () => {
  const app = createFakeApp();
  registerUsageRoutes(app);
  for (const req of [{ widgetAccess: {} }, { mcpIntegration: {} }]) {
    const response = createFakeResponse();
    await app.routes.get('GET /api/usage/context-samples')(req, response);
    assert.equal(response.statusCode, 403);
  }
});
