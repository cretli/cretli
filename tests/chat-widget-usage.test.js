import { renderKeyReport } from '../app_front/features/chat/widgets/usage/keyReportView.js';
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildUsageWidgetModel, describeUsageWidgetFallback, readUsageWidgetProps, usageWidgetSummaryQuery } from '../lib/chat-widgets/types/usage.js';
import { validateChatWidget } from '../lib/chat-widgets/registry.js';
import { WIDGET_MCP_TOOLS } from '../lib/mcp/builtin/widget-tools.js';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { renderUsageWidgetBody } from '../app_front/features/chat/widgets/usage/usageWidgetView.js';
import { renderUsageWidget } from '../app_front/features/chat/widgets/usage/index.js';
import { en } from '../app_front/i18n/en.js';
import { dataActions, flattenLit } from './helpers/flatten-lit.js';

const summary = {
  ok: true,
  summary: {
    totalUsd: 1.5, estimatedUsd: 0.25, runs: 12,
    buckets: { totalTokens: 123456 },
    cost: { actualUsd: 1.5, estimatedUsd: 0.25 },
    kpi: {
      today: { tokens: 1000, usd: 0.1, estimatedUsd: 0, runs: 2 },
      week: { tokens: 123456, usd: 1.5, estimatedUsd: 0.25, runs: 12 },
      month: { tokens: 200000, usd: 3, estimatedUsd: 0.5, runs: 20 },
    },
  },
};
const limits = {
  ok: true,
  planLimits: [
    { harness: 'claude', rateLimitType: 'five_hour', utilization: 42.4, resetsAt: '2026-11-28T15:00:00.000Z', status: 'allowed' },
    { harness: 'codex', rateLimitType: 'seven_day', utilization: 95, resetsAt: '2026-12-01T00:00:00.000Z', status: 'allowed_warning' },
    { harness: 'antigravity', rateLimitType: 'gemini:five_hour', utilization: null, expired: true, resetsAt: '2026-11-01T00:00:00.000Z' },
  ],
  lockouts: [{ harness: 'codex', model: 'gpt-5', resetAt: '2026-11-28T18:00:00.000Z' }],
};

// Props schema.
assert.equal(validateChatWidget('usage', {}).ok, true);
assert.equal(validateChatWidget('usage', { chat_id: 'chat-1' }).ok, true);
assert.equal(validateChatWidget('usage', { chat_id: '' }).ok, false);
assert.equal(validateChatWidget('usage', { range: '30d' }).ok, false);
assert.deepEqual(readUsageWidgetProps({ chat_id: ' c-1 ' }), { chatId: 'c-1' });
assert.deepEqual(usageWidgetSummaryQuery({ chatId: '' }), { range: '7d' });
assert.deepEqual(usageWidgetSummaryQuery({ chatId: 'c-1' }), { range: '7d', chatId: 'c-1' });

// View model and fallback.
const model = buildUsageWidgetModel(summary, limits);
assert.deepEqual(model.total, { tokens: 123456, usd: 1.5, estimatedUsd: 0.25, runs: 12 });
assert.equal(model.limits.length, 3);
assert.equal(model.limits[2].utilization, null, 'an expired window has no percentage');
assert.equal(model.limits[2].resetsAt, '');
assert.equal(describeUsageWidgetFallback(model), [
  'Usage 7d: 123456 tokens, $1.50 measured, $0.25 estimated, 12 runs',
  'Today: 1000 tokens, $0.10 measured',
  'Limit claude five_hour: 42% used, resets 2026-11-28T15:00:00.000Z',
  'Limit codex seven_day: 95% used, resets 2026-12-01T00:00:00.000Z',
  'Limit antigravity gemini:five_hour: usage unknown (expired)',
  'Locked: codex/gpt-5 until 2026-11-28T18:00:00.000Z',
].join('\n'));
const empty = buildUsageWidgetModel(null, null);
assert.equal(empty.summaryAvailable, false);
assert.equal(empty.limitsAvailable, false);
assert.equal(describeUsageWidgetFallback(empty), 'Usage totals unavailable\nPlan limits unavailable');
assert.equal(describeUsageWidgetFallback(buildUsageWidgetModel(summary, { ok: true, planLimits: [], lockouts: [] })).split('\n')[2], 'No plan-limit readings');

// Renderer: read-only (the only action is Refresh), totals, limits with meters, lockouts.
{
  const markup = flattenLit(renderUsageWidgetBody({ model, chatId: '', formatTime: (iso) => `T(${iso})` }));
  assert.deepEqual(dataActions(markup), ['refresh']);
  assert.match(markup, /data-usage-scope="all"/);
  assert.ok(markup.includes(en.chatWidgets.usage.title));
  assert.match(markup, /data-usage-kpi="chatWidgets.usage.range7d"/);
  assert.match(markup, /data-usage-kpi="chatWidgets.usage.today"/);
  assert.match(markup, /<cr-meter \.value="42"/);
  assert.match(markup, /data-level="high"/);
  assert.ok(markup.includes('resets T(2026-11-28T15:00:00.000Z)'));
  assert.ok(markup.includes(en.chatWidgets.usage.unknownPercent));
  assert.match(markup, /data-lockout="codex"/);
}
{
  const markup = flattenLit(renderUsageWidgetBody({ model: empty, chatId: 'chat-1' }));
  assert.match(markup, /data-usage-scope="chat"/);
  assert.match(markup, /data-usage-part="summary"/);
  assert.match(markup, /data-usage-part="limits"/);
}
assert.ok(flattenLit(renderUsageWidgetBody({ model: null })).includes(en.chatWidgets.loading));
assert.match(flattenLit(renderUsageWidget({ props: { chat_id: 'chat-1' } })), /<cr-usage-widget chat-id="chat-1">/);

// widget_show reads the same data as usage_summary / usage_plan_limits; failures degrade to text.
const handler = WIDGET_MCP_TOOLS[0].handler;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-widget-usage-'));
try {
  setBuiltinMcpRuntimeDeps({ dataDir, chatWidgetStore: createChatWidgetStore({ dataDir }) });
  const session = { chatId: 'chat-1', workspaceFolder: dataDir };
  /** @type {any[]} */
  const ops = [];
  const client = {
    async usageControl(/** @type {any} */ args) {
      ops.push(args);
      return args.op === 'summary' ? summary : limits;
    },
  };
  const result = await handler({ type: 'usage', props: { chat_id: 'chat-1' } }, { session, client });
  const text = result.content.map((/** @type {any} */ part) => part.text || '').join('\n');
  assert.match(text, /^Chat widget usage \(live\)\nUsage 7d: 123456 tokens/);
  assert.match(text, /\ncretli-widget id=/);
  assert.deepEqual(ops, [{ op: 'summary', range: '7d', chatId: 'chat-1' }, { op: 'plan_limits' }]);
  const failing = { async usageControl() { throw new Error('refused'); } };
  const degraded = await handler({ type: 'usage', props: {} }, { session, client: failing });
  assert.match(degraded.content[0].text, /Usage totals unavailable\nPlan limits unavailable/);
} finally {
  fs.rmSync(dataDir, { recursive: true, force: true });
}

{
  const row = { provider: 'openai', keyTag: 'key-example', model: 'example-model', feature: 'quick-replies',
    day: '2026-03-19', micros: 150, missing: 0, tokens: 100 };
  const report = flattenLit(renderKeyReport({ today: '2026-03-20',
    rows: [row, { ...row, day: '2026-02-28', micros: 9000000 }],
    recent: [{ ...row, includesTitle: true, at: '2026-03-19T10:00:00Z', usd: 0.00015 }] }));
  assert.ok(report.includes(en.usage.keyMonth));
  assert.ok(report.includes(en.usage.keyToday));
  assert.match(report, /100%/);
  assert.ok(report.includes(en.quickReplies.combinedCost));
  assert.match(report, /OpenAI/);
  assert.match(report, /key-example/);
  assert.match(report, /0\.00015/);
  assert.doesNotMatch(report, /9\.00015/);
  assert.ok(flattenLit(renderKeyReport(null)).includes(en.usage.loadFailed));
  assert.ok(flattenLit(renderKeyReport({ today: '2026-03-20', rows: [] })).includes(en.usage.keyEmpty));
}

{
  const now = Date.UTC(2026, 2, 20);
  const resetsAt = new Date(now + 3.5 * 86400000).toISOString();
  const weekly = { rateLimitType: 'pool:seven_day', resetsAt, utilization: 60, harness: 'example' };
  const render = patch => flattenLit(renderUsageWidgetBody({ now, model:
    buildUsageWidgetModel(null, { planLimits: [{ ...weekly, ...patch }] }) }));
  assert.match(render({}), /data-pace="behind"/);
  assert.match(render({}), /aria-valuenow="40"/);
  assert.match(render({}), /17.1%.*14.3%/);
  assert.match(render({ utilization: 30 }), /data-pace="ahead"/);
  assert.match(render({ utilization: 50 }), /data-pace="even"/);
  for (const patch of [{ stale: true }, { expired: true }, { resetsAt: '' }, { scopeMismatch: true },
    { resetsAt: new Date(now - 1000).toISOString() }, { utilization: null }, { rateLimitType: 'five_hour' }]) {
    assert.doesNotMatch(render(patch), /data-pace=/);
  }
}
