/**
 * Settings -> Performance -> "MCP tools": the panel reads the real server-metrics
 * contract (`tools` histogram rows labelled `POST /api/mcp/bridge/call:<tool>` and
 * `loop_blocks_by_tool`), tolerates an older payload without those fields, and every
 * label it uses exists in both dictionaries.
 */
import './helpers/isolated-data-dir.js';
import './helpers/stub-style-imports.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRouteHistogram } from '../lib/server-health/route-histogram.js';
import { summarizeLoopBlocksByDetail } from '../lib/server-health/loop-blocks.js';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';
import { flattenLit } from './helpers/flatten-lit.js';

const { performanceToolRows, renderPerformanceTools } = await import('../app_front/features/settings/performanceSettings.js');
const PREFIX = 'POST /api/mcp/bridge/call:';

function backendReport() {
  let now = 1_000_000;
  const tools = createRouteHistogram({ now: () => now });
  for (const ms of [3, 5, 9, 120]) tools.record(`${PREFIX}todo_list`, ms);
  tools.record(`${PREFIX}chat_find`, 40);
  const recent = [
    { at: now, durationMs: 250, attribution: `${PREFIX}todo_list` },
    { at: now, durationMs: 150, attribution: `${PREFIX}todo_list` },
    { at: now, durationMs: 300.4, attribution: `${PREFIX}chat_find` },
    { at: now, durationMs: 900, attribution: 'GET /api/chats' },
  ];
  return { tools: tools.snapshot({ top: 30 }), loop_blocks_by_tool: summarizeLoopBlocksByDetail(recent) };
}

test('tool rows follow the backend contract: blocks by total time, latency per window', () => {
  const { blocks, latency } = performanceToolRows(backendReport(), '1m');
  assert.deepEqual(blocks, [
    { label: 'todo_list', totalMs: 400, count: 2, maxMs: 250 },
    { label: 'chat_find', totalMs: 300.4, count: 1, maxMs: 300.4 },
  ]);
  const todo = latency.find((row) => row.label === 'todo_list');
  assert.equal(todo.count, 4);
  assert.ok(todo.p50 > 0 && todo.p95 >= todo.p50, JSON.stringify(todo));
  assert.ok(latency.every((row) => !row.label.startsWith('POST ')), 'route prefix is stripped');
});

test('older payload without tool fields renders "not reported", empty arrays render "no data"', () => {
  assert.deepEqual(performanceToolRows({ routes: [] }, '1m'), { blocks: null, latency: null });
  assert.deepEqual(performanceToolRows(null, '1m'), { blocks: null, latency: null });
  const legacy = flattenLit(renderPerformanceTools({ routes: [] }, '1m'));
  assert.equal(legacy.split(en.performance.toolsUnavailable).length - 1, 2);
  assert.doesNotMatch(legacy, /<table>/);
  const empty = flattenLit(renderPerformanceTools({ tools: [], loop_blocks_by_tool: [] }, '1m'));
  assert.equal(empty.split(en.performance.toolsEmpty).length - 1, 2);
  // A window without calls and malformed rows are skipped instead of breaking the table.
  const odd = performanceToolRows({ tools: [{ route: `${PREFIX}x`, windows: { '1m': { count: 0 } } }, null, { route: 7 }], loop_blocks_by_tool: [{}, { label: 'y' }] }, '1m');
  assert.deepEqual(odd, { blocks: [{ label: 'y', totalMs: 0, count: 0, maxMs: 0 }], latency: [] });
});

test('rendered section shows both tables with translated headings', () => {
  const markup = flattenLit(renderPerformanceTools(backendReport(), '1m'));
  for (const key of ['tools', 'toolBlocks', 'toolLatency', 'tool', 'blockedMs', 'blockCount', 'maxMs', 'calls', 'p50', 'p95']) {
    assert.ok(markup.includes(en.performance[key]), key);
  }
  assert.equal((markup.match(/<table>/g) || []).length, 2);
  assert.match(markup, /<td>todo_list<\/td><td>400<\/td><td>2<\/td><td>250<\/td>/);
});

test('every MCP tools key exists in en and pl', () => {
  for (const key of ['tools', 'toolBlocks', 'toolLatency', 'tool', 'blockedMs', 'blockCount', 'maxMs', 'calls', 'p50', 'toolsEmpty', 'toolsUnavailable']) {
    assert.equal(typeof en.performance[key], 'string', `en ${key}`);
    assert.equal(typeof pl.performance[key], 'string', `pl ${key}`);
  }
  assert.equal(pl.performance.tools, 'Narzędzia MCP');
});

test('performance settings mounts in diagnostics-performance rather than connection', () => {
  const source = fs.readFileSync(new URL('../app_front/features/settings/performanceSettings.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(source, /data-settings-tab="diagnostics-performance"/);
  assert.doesNotMatch(source, /data-settings-tab="connection"/);
  assert.match(source, /export function refreshPerformanceSettings\(/);
  assert.match(html, /<section class="settings-section" data-settings-tab="diagnostics-performance"/);
});
