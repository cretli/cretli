import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { noteHarnessUsageLimit, clearHarnessUsageLimit, readHarnessUsageLimitHistory } from '../lib/harness-usage-limits.js';
import { buildModelPickHistory } from '../lib/model-pick-history.js';
import { pickModelForPurpose } from '../lib/model-pick-service.js';
import { resolveStartupLockoutWorkspaceKey } from '../lib/startup-lockout-workspace.js';

const a = { credentialProfileId: 'fresh-a', accountId: 'wallet-a', credentialProfileGeneration: 1, authMethod: 'controlled' };
const b = { ...a, credentialProfileId: 'fresh-b', accountId: 'wallet-b' };
const input = (dataDir, profile) => ({
  role: 'implement', dataDir, profiles: { qwen: profile }, delegations: [], planLimits: [], outcomes: { roles: {} },
});
function rank(dataDir, profile, history) {
  return pickModelForPurpose({
    ...input(dataDir, profile), credentialProfiles: { qwen: profile }, history,
    harnesses: [{ id: 'qwen', enabled: true, ready: true, can_delegate: true }],
    modelsByHarness: { qwen: { favorites_configured: true, items: ['model-a', 'model-b'].map((id) => ({ id, roles: ['implement'], cost_tier: 1, quality_tier: 3, speed_tier: 3 })) } },
    costPolicy: false, explore: false, overrides: false, shadow: false, planLimitsRefresh: false,
  });
}

test('G9 persisted fresh quota history is scoped before real picker ranking, with no active lockout', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-profile-'));
  try {
    assert.equal(noteHarnessUsageLimit({ harness: 'qwen', model: 'model-a', message: 'Usage limit reached. Try again later.', ...a, dataDir }), true);
    clearHarnessUsageLimit('qwen', 'model-a', dataDir);
    const rows = readHarnessUsageLimitHistory({ dataDir });
    assert.equal(rows[0].credentialProfileGeneration, 1);
    assert.equal(rows[0].authMethod, 'controlled');
    const ha = buildModelPickHistory(input(dataDir, a));
    const hb = buildModelPickHistory(input(dataDir, b));
    assert.deepEqual(ha.lockouts, []);
    assert.deepEqual(ha.freshLimitHits, { qwen: { whole: false, models: ['model-a'] } });
    assert.deepEqual(hb.freshLimitHits, {});
    assert.equal(rank(dataDir, a, ha).pick.model, 'model-b');
    assert.equal(rank(dataDir, b, hb).pick.model, 'model-a');
    const shared = { ...b, accountId: a.accountId };
    assert.deepEqual(buildModelPickHistory(input(dataDir, shared)).freshLimitHits, ha.freshLimitHits);
    assert.equal(rank(dataDir, shared).pick.model, 'model-b');
    assert.equal(rank(dataDir, b, { freshLimitHits: { qwen: { ...a, whole: true } } }).pick.model, 'model-a');
    assert.equal(rank(dataDir, shared, { freshLimitHits: rows }).pick.model, 'model-b');
    assert.deepEqual(buildModelPickHistory({ ...input(dataDir, b), freshLimitHits: [{ harness: 'qwen', model: '', ...a }] }).freshLimitHits, {});
    assert.deepEqual(buildModelPickHistory({ ...input(dataDir, a), freshLimitHits: [{ harness: 'qwen', model: '', credentialProfileId: a.credentialProfileId, credentialProfileGeneration: 2, authMethod: a.authMethod }] }).freshLimitHits, {});
    assert.deepEqual(buildModelPickHistory({ ...input(dataDir, a), freshLimitHits: [{ harness: 'qwen', model: '', credentialProfileId: a.credentialProfileId, authMethod: 'different' }] }).freshLimitHits, {});
    for (const legacy of [{ qwen: 1 }, [{ harness: 'qwen', model: '' }]]) {
      assert.deepEqual(buildModelPickHistory({ ...input(dataDir, b), freshLimitHits: legacy }).freshLimitHits, { qwen: { whole: true, models: [] } });
    }
    const workspaceFolder = path.join(dataDir, 'workspace');
    const workspaceKey = resolveStartupLockoutWorkspaceKey({ workspaceFolder });
    const infra = { harness: 'qwen', model: '', ...a, workspaceKey, code: 'startup_failure' };
    assert.deepEqual(buildModelPickHistory({ ...input(dataDir, b), workspaceFolder, freshLimitHits: [infra] }).freshLimitHits, { qwen: { whole: true, models: [] } });
    assert.deepEqual(buildModelPickHistory({ ...input(dataDir, b), workspaceFolder: path.join(dataDir, 'other'), freshLimitHits: [infra] }).freshLimitHits, {});
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('G9 persisted whole-account and unavailable incidents retain identity, while legacy stays conservative', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-wallet-'));
  const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-empty-'));
  const history = (profile, dir = dataDir) => buildModelPickHistory({ ...input(dir, profile), profiles: { codex: profile } });
  try {
    noteHarnessUsageLimit({ harness: 'codex', model: 'model-a', message: 'Usage limit reached. Try again later.', ...a, dataDir });
    clearHarnessUsageLimit('codex', '', dataDir);
    assert.deepEqual(history(a).freshLimitHits, { codex: { whole: true, models: [] } });
    assert.deepEqual(history(b).freshLimitHits, {});
    assert.deepEqual(history({ ...b, accountId: a.accountId }).freshLimitHits, history(a).freshLimitHits);
    assert.deepEqual(history(a, otherDir).freshLimitHits, {});
    // A rebind/generation change is a distinct incident, even inside the history dedupe window.
    noteHarnessUsageLimit({ harness: 'codex', message: 'Usage limit reached. Try again later.', ...a, accountId: b.accountId, credentialProfileGeneration: 2, dataDir });
    assert.equal(readHarnessUsageLimitHistory({ dataDir }).length, 2);
    clearHarnessUsageLimit('codex', '', dataDir);
    noteHarnessUsageLimit({ harness: 'codex', model: 'missing-model', message: 'Model [missing-model] is not available right now.', ...a, dataDir });
    const unavailable = readHarnessUsageLimitHistory({ dataDir }).find((row) => row.code === 'model_unavailable');
    assert.equal(unavailable.accountId, a.accountId);
    assert.equal(unavailable.credentialProfileGeneration, 1);
    assert.equal(unavailable.authMethod, a.authMethod);
    noteHarnessUsageLimit({ harness: 'codex', message: 'Usage limit reached. Try again later.', dataDir });
    clearHarnessUsageLimit('codex', '', dataDir);
    assert.deepEqual(history({ ...b, accountId: 'independent-c' }).freshLimitHits, { codex: { whole: true, models: [] } });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(otherDir, { recursive: true, force: true });
  }
});
