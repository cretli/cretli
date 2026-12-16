import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { noteHarnessPlanLimit, readHarnessPlanLimits } from '../lib/usage/harness-health.ts';
import { buildModelPickHistory } from '../lib/model-pick-history.js';
import { pickModelForPurpose } from '../lib/model-pick-service.js';
import { selectPlanWindows, buildPlanHeadroomSnapshot } from '../lib/model-pick-plan-window.js';
import { requestPlanLimitsRefresh } from '../lib/model-pick-plan-refresh.js';
import { recordPlanWindowReservation, applyPlanWindowReservations } from '../lib/plan-window-reservations.js';
import { createAgentRoomKernel } from '../lib/agent-harness/room-kernel.ts';
import { stageRunProfile } from '../lib/usage/run-profile.js';
import { beginHarnessRun } from '../lib/usage/harness-usage.ts';
import { getCodexPlanLimits } from '../lib/codex/codex-plan-limits.ts';
import { getClaudePlanLimits } from '../lib/claude/claude-plan-limits.ts';

// Exercise legacy behavior independently of the host's profile registry.
process.env.CRETLI_INTEGRATION_PROFILES_ENABLED = '0';

const now = Date.now();
const profile = (id, accountId = id) => ({ credentialProfileId: id, credentialProfileGeneration: 1, authMethod: 'controlled-provider', accountId });
const a = profile('profile-a');
const b = profile('profile-b');
const reading = (identity, utilization) => ({ harness: 'codex', rateLimitType: 'five_hour', utilization, observedAt: new Date(now - 1000).toISOString(), resetsAt: new Date(now + 3600000).toISOString(), ...identity });
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-profile-plan-'));

test('production history/cache and plan-window keep two identities and generations independent', () => {
  const dataDir = temp();
  try {
    noteHarnessPlanLimit({ ...reading(a, 100), dataDir });
    noteHarnessPlanLimit({ ...reading(b, 10), dataDir });
    const history = buildModelPickHistory({ role: 'implement', dataDir, profiles: { codex: b }, delegations: [], lockouts: [], outcomes: { roles: {} }, freshLimitHits: {} });
    assert.equal(history.planLimits.length, 1);
    assert.equal(history.planLimits[0].utilization, 10);
    assert.equal(history.planLimits[0].credentialProfileId, b.credentialProfileId);
    const all = [reading(a, 100), reading(b, 10)];
    assert.deepEqual(selectPlanWindows(all, 'codex', 'gpt-test', b).map(({ row }) => row.utilization), [10]);
    assert.deepEqual(buildPlanHeadroomSnapshot({ planLimits: all, harnessId: 'codex', modelId: 'gpt-test', profiles: { codex: b }, now }), buildPlanHeadroomSnapshot({ planLimits: [reading(b, 10)], harnessId: 'codex', modelId: 'gpt-test', now }));
    assert.equal(readHarnessPlanLimits('codex', { dataDir, profiles: { codex: { ...b, credentialProfileGeneration: 2 } } }).length, 0);
    assert.equal(readHarnessPlanLimits('codex', { dataDir, profiles: { codex: { ...b, authMethod: 'other-method' } } }).length, 0);
    const rb = reading(b, 10);
    const reservation = recordPlanWindowReservation({ harness: 'codex', model: 'gpt-test', role: 'implement', idempotencyKey: 'reserve-a', planLimits: [reading(a, 40)], dataDir, now });
    assert.equal(reservation.recorded, 1);
    assert.ok(applyPlanWindowReservations([reading(a, 40)], { dataDir, now })[0].utilization > 40);
    assert.equal(applyPlanWindowReservations([rb], { dataDir, now })[0].utilization, 10);
    recordPlanWindowReservation({ harness: 'codex', model: 'gpt-test', role: 'implement', idempotencyKey: 'reserve-b', planLimits: [{ ...rb, observedAt: new Date(now + 1).toISOString() }], dataDir, now });
    assert.ok(applyPlanWindowReservations([reading(a, 40)], { dataDir, now })[0].utilization > 40, 'a newer B reading never prunes the A reservation');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'harness-plan-limits.json'))).length, 2);
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('production picker detached refresh receives B, and concurrent A/B refreshes do not coalesce', async () => {
  const dataDir = temp();
  const calls = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const refreshers = { codex: async (args) => { calls.push(args); await gate; } };
  try {
    pickModelForPurpose({ purpose: '', role: 'implement', harnesses: [], dataDir, credentialProfiles: { codex: b }, costPolicy: false, explore: false, overrides: false, shadow: false, delegations: [], lockouts: [], outcomes: { roles: {} }, freshLimitHits: {}, planLimits: [reading(a, 100)], planLimitsRefreshers: refreshers, now });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].credentialProfile, b);
    assert.deepEqual(requestPlanLimitsRefresh({ dataDir, profiles: { codex: a }, refreshers, now }), ['codex']);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].credentialProfile, a);
    assert.deepEqual(requestPlanLimitsRefresh({ dataDir, profiles: { codex: b }, refreshers, now }), []);
  } finally { release(); await gate; fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('unsupported managed limits never consult a host query or refresh another harness', async () => {
  let hostCalls = 0;
  const started = requestPlanLimitsRefresh({ profiles: { codex: b }, refreshers: { codex: async ({ credentialProfile }) => { assert.deepEqual(credentialProfile, b); return { available: false }; }, claude: () => { hostCalls++; } }, now });
  assert.deepEqual(started, ['codex']);
  const claude = await getClaudePlanLimits({ credentialProfile: b, allowEphemeral: true });
  assert.equal(claude.available, false);
  assert.equal(hostCalls, 0);
  // Explicit managed selection stays unavailable even while the feature flag is off.
  assert.equal((await getCodexPlanLimits({ credentialProfile: b })).available, false);
});

test('room event producer stores the late run A plan snapshot independently of active run B', () => {
  const dataDir = temp();
  const kernel = createAgentRoomKernel({ transport: 'claude', usageDataDir: dataDir, persistHistory: () => {} });
  const room = kernel.createRoomState({ sessionKey: 'profile-plan', chatId: '' });
  const snapshot = (id) => ({ id, harness: 'claude', identityGeneration: 1, authMethod: 'controlled-provider', endpoint: '', accountId: id });
  try {
    stageRunProfile(room, snapshot('profile-a'));
    beginHarnessRun(room, { runId: 'plan-run-a' });
    stageRunProfile(room, snapshot('profile-b'));
    beginHarnessRun(room, { runId: 'plan-run-b' });
    kernel.broadcastRoom(room, { type: 'sdkEvent', runId: 'plan-run-a', authMode: 'subscription', event: { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.9, resetsAt: new Date(now + 3600000).toISOString() } } });
    const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'harness-plan-limits.json')));
    assert.equal(stored[0].credentialProfileId, 'profile-a');
    assert.equal(stored[0].authMethod, 'controlled-provider');
    assert.equal(stored[0].accountId, 'profile-a');
    assert.equal(readHarnessPlanLimits('claude', { dataDir, profiles: { claude: b } }).length, 0);
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});


test('real picker ranks B from scoped history even when A is exhausted', () => {
  const dataDir = temp();
  try {
    noteHarnessPlanLimit({ ...reading(a, 100), dataDir });
    noteHarnessPlanLimit({ ...reading(b, 10), dataDir });
    const result = pickModelForPurpose({
      role: 'implement', purpose: '', dataDir, credentialProfiles: { codex: b },
      harnesses: [{ id: 'codex', enabled: true, ready: true, can_delegate: true }],
      modelsByHarness: { codex: { favorites_configured: true, items: [{ id: 'gpt-test', roles: ['implement'], cost_tier: 1, quality_tier: 3, speed_tier: 3 }] } },
      delegations: [], lockouts: [], outcomes: { roles: {} }, freshLimitHits: {},
      costPolicy: false, explore: false, overrides: false, shadow: false,
      planLimitsRefresh: false, now,
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.pick.harness, 'codex');
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('HTTP managed Claude selector stays managed while the feature flag is off', async () => {
  const { registerUsageRoutes } = await import('../lib/routes/usage-routes.js');
  const { saveProfileRegistry, loadProfileRegistry } = await import('../lib/integration-profiles/registry.js');
  const { createLegacyProfile } = await import('../lib/integration-profiles/contract.js');
  const previous = loadProfileRegistry();
  const flag = process.env.CRETLI_INTEGRATION_PROFILES_ENABLED;
  const handlers = new Map();
  const dataDir = temp();
  try {
    delete process.env.CRETLI_INTEGRATION_PROFILES_ENABLED;
    saveProfileRegistry({ profiles: [{ ...createLegacyProfile('claude'), id: 'profile-http', authMethod: 'claude-cli-config-dir' }], defaults: {} });
    registerUsageRoutes({ get: (url, handler) => handlers.set(url, handler), post: () => {} }, { dataDir });
    let body;
    const response = { status: () => response, json: (value) => { body = value; return value; } };
    await handlers.get('/api/usage/plan-limits')({ query: { credentialProfileId: 'profile-http', credentialProfileGeneration: '1' } }, response);
    assert.equal(body.profileId, 'profile-http');
    assert.equal(body.planLimits.available, false);
    assert.equal(body.planLimits.reason, 'profile-limits-unavailable');
  } finally {
    saveProfileRegistry(previous);
    if (flag === undefined) delete process.env.CRETLI_INTEGRATION_PROFILES_ENABLED;
    else process.env.CRETLI_INTEGRATION_PROFILES_ENABLED = flag;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
