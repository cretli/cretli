/**
 * Profile-scoped harness health: every run metric belongs to the pinned profile only.
 */
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildHarnessHealth } from '../lib/usage/harness-health.ts';
import { recordHarnessContextSample, readHarnessContextSamples } from '../lib/usage/harness-context-telemetry.ts';
import { stageRunProfile, bindRunProfile } from '../lib/usage/run-profile.js';
import { recordUsage } from '../lib/usage/usage-ledger.ts';
import { readUsageEvents } from '../lib/persist/usage-persist.js';

test('two profiles never share runs, tokens, errors, latency or context; legacy and unknown stay apart', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-profiles-'));
  try {
    const at = new Date().toISOString();
    const day = at.slice(0, 10);
    const run = (runId, { tokens, ...extra }) => {
      const base = { at, harness: 'sdk', provider: 'cursor', feature: 'chat', runId, ...extra };
      recordUsage({ ...base, eventType: 'delta', outcome: undefined, errorCode: undefined, tokens }, { dataDir });
      recordUsage({ ...base, eventType: 'run', outcome: extra.outcome || 'ok' }, { dataDir });
    };
    const a = { credentialProfileId: 'profile:a', credentialProfileGeneration: 2 };
    const b = { credentialProfileId: 'profile:b', credentialProfileGeneration: 1 };
    run('a', { ...a, latencyMs: 100, tokens: { textInput: 10 } });
    run('a-old-login', { ...a, credentialProfileGeneration: 1, latencyMs: 700, tokens: { textInput: 1 } });
    run('b', { ...b, latencyMs: 900, outcome: 'error', errorCode: 'b_only', tokens: { textInput: 1000 } });
    run('legacy', { credentialProfileId: 'legacy:sdk', credentialProfileGeneration: 1, latencyMs: 300, tokens: { textInput: 5 } });
    run('pre-profiles', { latencyMs: 300, tokens: { textInput: 7 } });
    run('unknown', { billingIdentityUnresolved: true, outcome: 'error', errorCode: 'unknown_only', tokens: { textInput: 5000 } });

    const room = (chatId, id, generation) => {
      const value = { chatId, _runId: `${chatId}-run` };
      stageRunProfile(value, { id, harness: 'sdk', identityGeneration: generation, authMethod: 'x' });
      bindRunProfile(value, value._runId);
      return value;
    };
    const sample = (target, totalTokens) => recordHarnessContextSample({
      dataDir, harness: 'sdk', room: target,
      event: { observedAt: at, usage: { inputTokens: totalTokens, totalTokens }, contextWindowTokens: 10000 },
    });
    sample(room('chat-a', 'profile:a', 2), 1000);
    sample(room('chat-b', 'profile:b', 1), 9000);
    sample({ chatId: 'chat-host', _runId: 'host' }, 2000);
    sample({ chatId: 'chat-unknown', _runId: 'lost', _hasProfiledRuns: true }, 8000);

    const events = readUsageEvents({ from: day, to: `${day}T23:59:59.999Z`, dataDir });
    const contextSamples = readHarnessContextSamples({ dataDir });
    const health = (profile) => buildHarnessHealth({
      harness: 'sdk', from: day, to: day, dataDir, events, contextSamples,
      profiles: profile ? { sdk: profile } : null,
    });

    const scopedA = health({ id: 'profile:a', identityGeneration: 2 });
    assert.equal(scopedA.runs, 1);
    assert.equal(scopedA.errorRuns, 0);
    assert.deepEqual(scopedA.lastErrors, []);
    assert.equal(scopedA.tokenUsage.inputTokens, 10);
    assert.equal(scopedA.p95LatencyMs, 100);
    assert.equal(scopedA.contextUsage.samples, 1);
    assert.equal(scopedA.contextUsage.peakContextTokens, 1000);
    assert.equal(scopedA.daily[0].runs, 1);
    assert.deepEqual(scopedA.unclassifiedErrors, { items: [], compat: [] });

    const scopedB = health({ id: 'profile:b', identityGeneration: 1 });
    assert.deepEqual(scopedB.lastErrors.map((row) => row.errorCode), ['b_only']);
    assert.equal(scopedB.tokenUsage.inputTokens, 1000);

    const legacy = health({ id: 'legacy:sdk', identityGeneration: 1 });
    assert.equal(legacy.runs, 2);
    assert.equal(legacy.tokenUsage.inputTokens, 12);
    assert.deepEqual(legacy.lastErrors, []);
    assert.equal(legacy.contextUsage.peakContextTokens, 2000);

    const empty = health({ id: 'profile:none', identityGeneration: 1 });
    assert.equal(empty.runs, 0, 'no fallback to host telemetry');
    assert.equal(empty.contextUsage.samples, 0);

    assert.equal(health(null).runs, 6, 'the unscoped host view is unchanged');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
