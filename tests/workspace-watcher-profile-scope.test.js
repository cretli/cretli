import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLegacyProfile } from '../lib/integration-profiles/contract.js';
import { loadProfileRegistry, saveProfileRegistry } from '../lib/integration-profiles/registry.js';
import { upsertWorkspaceWatcher, getWorkspaceWatcher, appendWorkspaceWatcherCycle } from '../lib/persist/workspace-watchers-persist.js';
import { ensureWatcherHarnessProfile, ensureWatcherUsageProfiles, watcherUsageProfiles } from '../lib/workspace-watcher-profile-scope.js';

test('watcher freezes before the first gate, survives defaults/binding changes and preserves the cycle snapshot', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-watcher-profile-'));
  const workspace = path.join(dataDir, 'workspace');
  const previous = loadProfileRegistry();
  const flag = process.env.CRETLI_INTEGRATION_PROFILES_ENABLED;
  const profile = (id, account) => ({ ...createLegacyProfile('claude'), id, authMethod: 'claude-cli-config-dir', billingAccountId: account });
  try {
    process.env.CRETLI_INTEGRATION_PROFILES_ENABLED = '1';
    const profiles = [profile('profile-a', 'account-a'), profile('profile-b', 'account-b')];
    saveProfileRegistry({ profiles, defaults: { claude: 'profile-b' } });
    const absent = { mode: 'off', policy: {} };
    assert.equal(ensureWatcherUsageProfiles(absent, workspace, dataDir), absent, 'opening settings without a watcher does not create one');
    upsertWorkspaceWatcher(workspace, { mode: 'autopilot' }, { dataDir });
    const first = ensureWatcherUsageProfiles(getWorkspaceWatcher(workspace, { dataDir }), workspace, dataDir);
    assert.equal(watcherUsageProfiles(first).claude.id, 'profile-b');
    saveProfileRegistry({ profiles: [profiles[0], { ...profiles[1], billingAccountId: 'new-binding' }], defaults: { claude: 'profile-a' } });
    const reloaded = ensureWatcherUsageProfiles(getWorkspaceWatcher(workspace, { dataDir }), workspace, dataDir);
    assert.equal(watcherUsageProfiles(reloaded).claude.id, 'profile-b');
    assert.equal(watcherUsageProfiles(reloaded).claude.accountId, 'account-b');
    const frozen = watcherUsageProfiles(reloaded);
    upsertWorkspaceWatcher(workspace, {
      ...appendWorkspaceWatcherCycle(reloaded, { cycleId: 'pinned-cycle', todoIds: ['todo'], chatId: 'chat', startedAt: new Date().toISOString(), credentialProfiles: frozen }),
      policy: { ...reloaded.policy, credentialProfiles: { claude: { ...frozen.claude, id: 'profile-a', accountId: 'account-a', accessToken: 'must-not-persist' } } },
    }, { dataDir });
    const cycle = getWorkspaceWatcher(workspace, { dataDir });
    assert.equal(watcherUsageProfiles(cycle).claude.id, 'profile-b');
    assert.equal(cycle.policy.credentialProfiles.claude.accessToken, undefined);

    // Existing watcher in mode 'off' must not be mutated by ensureWatcherUsageProfiles.
    const offWorkspace = path.join(dataDir, 'workspace-off');
    upsertWorkspaceWatcher(offWorkspace, { mode: 'off' }, { dataDir });
    const offBefore = getWorkspaceWatcher(offWorkspace, { dataDir });
    const offAfter = ensureWatcherUsageProfiles(offBefore, offWorkspace, dataDir);
    assert.equal(watcherUsageProfiles(offAfter), null);
    assert.equal(getWorkspaceWatcher(offWorkspace, { dataDir }).updatedAt, offBefore.updatedAt);

    // ensureWatcherHarnessProfile seeds legacy:<harness> for an unseen harness,
    // preserves an existing pin, and fails closed when a configured harness has no default.
    const freshWorkspace = path.join(dataDir, 'workspace-fresh');
    upsertWorkspaceWatcher(freshWorkspace, { mode: 'autopilot' }, { dataDir });
    saveProfileRegistry({ profiles: [profile('profile-a', 'claude')], defaults: {} });
    const unpinnedConfigured = ensureWatcherHarnessProfile(getWorkspaceWatcher(freshWorkspace, { dataDir }), 'claude', freshWorkspace, dataDir);
    assert.equal(unpinnedConfigured.frozen?.claude, undefined, 'configured harness without a default stays unpinned');
    assert.equal(loadProfileRegistry().defaults.claude, undefined, 'must not fabricate a default for a configured harness');
    const seededFresh = ensureWatcherHarnessProfile(getWorkspaceWatcher(freshWorkspace, { dataDir }), 'mock', freshWorkspace, dataDir);
    assert.equal(seededFresh.frozen?.mock?.id, 'legacy:mock');
    assert.equal(watcherUsageProfiles(getWorkspaceWatcher(freshWorkspace, { dataDir }))?.mock?.id, 'legacy:mock');
  } finally {
    saveProfileRegistry(previous);
    if (flag === undefined) delete process.env.CRETLI_INTEGRATION_PROFILES_ENABLED;
    else process.env.CRETLI_INTEGRATION_PROFILES_ENABLED = flag;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
