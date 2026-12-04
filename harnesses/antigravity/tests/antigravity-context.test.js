import '../../../tests/helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { classifyAntigravityContextReading, parseAntigravityNativeCommand, readAntigravityCommandNames } from '../antigravity-context.js';
import { buildAntigravityUsageEvents, runAntigravityPrompt } from '../antigravity-client.js';
import { findAntigravityTranscriptPath, parseAntigravityContextUsage, readAntigravityContextUsage } from '../antigravity-context-usage.js';
import { getAntigravityPlanLimits, noteAntigravityTier, readAntigravityTier, resetAntigravityTierForTests } from '../antigravity-plan-limits.js';
import { noteHarnessUsageLimit } from '../../../lib/harness-usage-limits.js';
import { resolveCacheTtl } from '../../../lib/usage/cache-state.ts';
import { summarizeChatHistoryUsage } from '../../../lib/persist/chat-history-usage.js';

const reading = (totalTokens) => ({ type: 'context_usage', usage: { inputTokens: totalTokens, totalTokens } });

test('only an advertised command at the very start is a native command', () => {
  assert.equal(parseAntigravityNativeCommand('/compact'), 'compact');
  assert.equal(parseAntigravityNativeCommand('  /goal ship the fix'), 'goal');
  assert.equal(parseAntigravityNativeCommand('/home/me/file.txt is broken'), '');
  assert.equal(parseAntigravityNativeCommand('/tmp is full'), '');
  assert.equal(parseAntigravityNativeCommand('please /compact'), '');
  assert.equal(parseAntigravityNativeCommand('/review now', ['review']), 'review');
  assert.equal(parseAntigravityNativeCommand('/compact', ['goal']), '');
  assert.deepEqual(readAntigravityCommandNames({ availableCommands: [{ name: 'goal' }, { name: '' }, {}] }), ['goal']);
});

test('compaction is the /compact turn or a large drop from a sizeable context', () => {
  assert.equal(classifyAntigravityContextReading({ previousTotal: 9000, event: reading(12000), command: 'compact' }), 'compacted_by_command');
  assert.equal(classifyAntigravityContextReading({ previousTotal: 300000, event: reading(60000) }), 'compacted');
  assert.equal(classifyAntigravityContextReading({ previousTotal: 300000, event: reading(250000) }), 'measured');
  // Small contexts fluctuate (a summary call can shrink 10K to 9K): not a compaction.
  assert.equal(classifyAntigravityContextReading({ previousTotal: 10335, event: reading(5000) }), 'measured');
  assert.equal(classifyAntigravityContextReading({ previousTotal: null, event: reading(5000) }), 'measured');
});

function fakeConnection({ replay }) {
  return (options) => ({
    close() {},
    async request(method) {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
      if (method === 'session/load') {
        options.onUpdate({ sessionId: 'saved', update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact' }] } });
        if (replay) options.onUpdate({ sessionId: 'saved', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'old' } } });
        return { sessionId: 'saved' };
      }
      if (method === 'session/prompt') return { stopReason: 'end_turn' };
      return {};
    },
  });
}

test('a resume that replays no history reports a dropped session', async () => {
  const base = { cwd: process.cwd(), model: 'default', mode: 'agent', prompt: 'hi', mcpServers: {}, sessionId: 'saved', onSession: async () => {}, onEvent: () => {}, checkPermission: async () => ({ outcome: 'proceed' }) };
  for (const replay of [true, false]) {
    let dropped = 0;
    let commands = [];
    await runAntigravityPrompt({ ...base, connectionFactory: fakeConnection({ replay }), onSessionDropped: async () => { dropped += 1; }, onCommands: (names) => { commands = names; } });
    assert.equal(dropped, replay ? 0 : 1);
    assert.deepEqual(commands, ['compact']);
  }
});

test('native Antigravity transcript reader parses per-call occupancy, cache and breakdown', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cretli-ag-ctx-'));
  try {
    const sessionId = 'session-1234';
    const logsDir = path.join(dir, sessionId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const lines = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-11-27T00:00:00Z', content: '[AVAILABLE AGENT SKILLS]\n- demo\n[CLAUDE.MD INSTRUCTIONS]\nrules\n[WORKSPACE CURSOR RULES]\nrule1\nHello world' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-27T00:00:05Z', model: 'gemini-4-neon-medium', input_tokens: 44000, cache_read_tokens: 0, output_tokens: 500, thinking: 'analyzing', tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a' } }] }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', created_at: '2026-11-27T00:00:06Z', content: 'file contents here' }),
      JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', created_at: '2026-11-27T00:00:10Z', model: 'gemini-4-neon-medium', input_tokens: 5000, cache_read_tokens: 44000, output_tokens: 200, thinking: 'done' }),
    ].join('\n') + '\n';
    writeFileSync(path.join(logsDir, 'transcript.jsonl'), lines, 'utf8');

    assert.equal(findAntigravityTranscriptPath(dir, '../escape'), '');
    const parsed = parseAntigravityContextUsage(lines);
    assert.equal(parsed.source, 'antigravity-cli');
    assert.equal(parsed.model, 'gemini-4-neon-medium');
    assert.equal(parsed.measurementId, 'step:5');
    assert.equal(parsed.contextWindowTokens, 1048576);
    assert.deepEqual(parsed.usage, {
      inputTokens: 49000,
      outputTokens: 200,
      totalTokens: 49200,
      cacheReadTokens: 44000,
      cacheWriteTokens: 0,
    });

    const full = readAntigravityContextUsage({ brainDir: dir, sessionId, contextWindowTokens: 1048576 });
    assert.equal(full.usage.totalTokens, 49200);
    assert.equal(full.usage.cacheReadTokens, 44000);
    assert.ok(full.breakdown && Array.isArray(full.breakdown.rows));
    const byId = Object.fromEntries(full.breakdown.rows.map((row) => [row.id, row.tokens]));
    assert.ok(byId.skills > 0);
    assert.ok(byId.memory > 0);
    assert.ok(byId.instructions > 0);
    assert.ok(byId.reasoning > 0);
    assert.ok(byId.toolCalls > 0);
    assert.ok(byId.toolResults > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('multi-call ACP turn keeps turn-summed ledger usage separate from single-call context occupancy', () => {
  const usage = { inputTokens: 131107, outputTokens: 12436, cachedReadTokens: 1140902, cachedWriteTokens: 0, thoughtTokens: 6785 };
  const [context, ledger] = buildAntigravityUsageEvents({
    result: { usage },
    usageUpdate: { used: 126004, size: 1048576 },
    model: 'gemini-4-neon-medium',
    observedAt: '2026-11-27T00:00:00.000Z',
    turnId: 'run-multi',
  });
  assert.equal(context.usage.totalTokens, 126004);
  assert.equal(context.usage.inputTokens, 126004);
  assert.equal(context.usage.cacheReadTokens, null);
  assert.equal(context.contextWindowTokens, 1048576);
  assert.equal(ledger.usage.inputTokens, 131107);
  assert.equal(ledger.usage.cacheReadTokens, 1140902);
});

test('ACP replay usage_update forwards initial context window via onUsageUpdate', async () => {
  const updates = [];
  const factory = (options) => ({
    close() {},
    async request(method) {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
      if (method === 'session/new') {
        options.onUpdate({ sessionId: 'fresh', update: { sessionUpdate: 'usage_update', used: 0, size: 1048576 } });
        return { sessionId: 'fresh' };
      }
      if (method === 'session/prompt') return { stopReason: 'end_turn' };
      return {};
    },
  });
  await runAntigravityPrompt({
    cwd: process.cwd(), model: 'default', mode: 'agent', prompt: 'hi', mcpServers: {},
    onSession: async () => {}, onEvent: () => {}, checkPermission: async () => ({ outcome: 'proceed' }),
    onUsageUpdate: (update) => updates.push(update),
    connectionFactory: factory,
  });
  assert.deepEqual(updates, [{ sessionUpdate: 'usage_update', used: 0, size: 1048576 }]);
});

test('cache TTL table recognizes antigravity and chat history preserves context_usage across usage deltas', () => {
  const ttl = resolveCacheTtl({ harness: 'antigravity', model: 'gemini-4-neon-medium' });
  assert.equal(ttl.harness, 'antigravity');
  assert.equal(ttl.known, false);
  assert.equal(ttl.reasonUnknown, 'unknown_ttl');

  const summary = summarizeChatHistoryUsage([
    { rec: { kind: 'sdk', harness: 'antigravity', event: { type: 'context_usage', model: 'gemini-4-neon-medium', contextWindowTokens: 1048576, usage: { inputTokens: 49000, totalTokens: 49200, cacheReadTokens: 44000 } } } },
    { rec: { kind: 'sdk', harness: 'antigravity', event: { type: 'usage', model: 'gemini-4-neon-medium', usage: { inputTokens: 5000, outputTokens: 200, cacheReadTokens: 44000 } } } },
  ]);
  assert.equal(summary.lastCallContextTokens, 49200);
  assert.equal(summary.lastCallContextWindowTokens, 1048576);
  assert.equal(summary.lastCallModel, 'gemini-4-neon-medium');
});

test('antigravity plan limits expose observed tier, active lockout reset and missing-cli state', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cretli-ag-limits-'));
  resetAntigravityTierForTests();
  try {
    assert.deepEqual(getAntigravityPlanLimits({ dataDir: dir, cliFound: false }), { available: false, reason: 'missing-cli' });
    assert.deepEqual(readAntigravityTier({ id: 'g1-pro-tier', name: 'Google AI Pro', upgradeUri: 'https://example.com' }), { id: 'g1-pro-tier', name: 'Google AI Pro' });
    noteAntigravityTier({ id: 'g1-pro-tier', name: 'Google AI Pro' }, '2026-11-27T01:00:00.000Z');
    const idle = getAntigravityPlanLimits({ dataDir: dir, cliFound: true, now: Date.parse('2026-11-27T01:05:00.000Z') });
    assert.equal(idle.available, true);
    assert.equal(idle.planType, 'Google AI Pro');
    assert.equal(idle.quotaViaCliOnly, true);
    assert.deepEqual(idle.windows, []);

    noteHarnessUsageLimit({
      harness: 'antigravity',
      model: 'gemini-4-neon-medium',
      message: 'Antigravity usage limit: Individual quota reached. Resets in 2h.',
      dataDir: dir,
    });
    const locked = getAntigravityPlanLimits({ dataDir: dir, cliFound: true });
    assert.equal(locked.windows.length, 1);
    assert.equal(locked.windows[0].utilization, 100);
    assert.equal(locked.windows[0].status, 'rejected');
    assert.ok(locked.windows[0].resetsAt);
  } finally {
    resetAntigravityTierForTests();
    rmSync(dir, { recursive: true, force: true });
  }
});
