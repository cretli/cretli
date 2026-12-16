/**
 * Unit tests for Settings → Harness version card (pure model + DOM contract).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';
import {
  buildHarnessVersionCardModel,
  buildOverviewVersionModel,
  buildUpdateJobSummary,
  collectUpdatablePackages,
  countUpdatableHarnesses,
  dockerEnvironmentNote,
  harnessNeedsInstall,
  packageCanBeUpdated,
  packageHasNewerVersion,
  packageUpdateHint,
  renderHarnessVersionCardHtml,
  verifyHarnessVersionCardDomContract,
} from '../app_front/features/settings/harnessVersionModel.js';

/** @param {string} key @param {object} [vars] */
function stubT(key, vars) {
  const leaf = key.replace(/^harnessVersion\./, '');
  const template = en.harnessVersion[leaf] || key;
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (_, name) => String(vars[name] ?? ''));
}

const samplePayload = {
  checkedAt: '2026-10-08T10:00:00.000Z',
  updateCheckedAt: '2026-10-08T11:00:00.000Z',
  updateFromCache: true,
  updateEnvironment: { docker: true, termux: false, notes: ['Custom note'] },
  harnesses: [{
    harness: 'sdk',
    label: 'Cursor SDK',
    canUpdate: true,
    status: 'ok',
    packages: [{
      name: '@cursor/sdk',
      installed: '1.0.37',
      latest: '1.0.40',
      mode: 'manifest-bump',
      channel: 'stable',
      behind: true,
      canUpdate: true,
      updateError: '',
    }, {
      name: '@cursor/broken',
      installed: '1.0.0',
      latest: '—',
      mode: 'current',
      canUpdate: false,
      updateError: 'registry timeout',
    }],
  }, {
    harness: 'openrouter',
    label: 'OpenRouter',
    canUpdate: false,
    packages: [],
  }],
};

test('en and pl harnessVersion key sets match', () => {
  assert.deepEqual(Object.keys(en.harnessVersion).sort(), Object.keys(pl.harnessVersion).sort());
});

test('countUpdatableHarnesses and overview model', () => {
  assert.equal(countUpdatableHarnesses(samplePayload), 1);
  const overview = buildOverviewVersionModel(samplePayload, { lang: 'en' });
  assert.equal(overview.updatableCount, 1);
  assert.equal(overview.harnesses.length, 2);
});

test('package hints cover behind, manifest-bump and updateError', () => {
  assert.match(packageUpdateHint({ mode: 'manifest-bump', canUpdate: true }, stubT), /bump the dependency/i);
  assert.match(packageUpdateHint({ behind: true, latest: '2.0.0', canUpdate: true }, stubT), /2\.0\.0/);
  assert.match(packageUpdateHint({ updateError: 'registry timeout' }, stubT), /registry timeout/);
});

test('canUpdate alone does not imply newer version in hints or overview badge', () => {
  const capabilityOnly = {
    harnesses: [{
      harness: 'codex',
      label: 'Codex',
      canUpdate: true,
      status: 'ok',
      packages: [{
        name: '@openai/codex-sdk',
        installed: '1.0.0',
        latest: '—',
        mode: 'current',
        behind: false,
        canUpdate: true,
      }],
    }],
  };
  assert.equal(countUpdatableHarnesses(capabilityOnly), 0);
  const hint = packageUpdateHint(capabilityOnly.harnesses[0].packages[0], stubT);
  assert.equal(hint, '');
  const model = buildHarnessVersionCardModel(capabilityOnly, 'codex', { lang: 'en' });
  assert.equal(model.hasUpdates, false);
  const html = renderHarnessVersionCardHtml(model, { t: stubT, harnessLabel: 'Codex' });
  assert.doesNotMatch(html, /update\(s\) available/i);
  assert.doesNotMatch(html, /A newer version is available upstream/i);
  assert.match(html, /Installed packages match the latest checked versions/i);
  const overviewHtml = renderHarnessVersionCardHtml(
    buildOverviewVersionModel(capabilityOnly, { lang: 'en' }),
    { t: stubT },
  );
  assert.doesNotMatch(overviewHtml, /harness-version-badge/);
  assert.match(overviewHtml, /Up to date/);
});

test('behind or manifest-bump drives badge and newer-version hints', () => {
  const behindPayload = {
    harnesses: [{
      harness: 'sdk',
      label: 'SDK',
      canUpdate: true,
      status: 'ok',
      packages: [{
        name: '@cursor/sdk',
        installed: '1.0.0',
        latest: '2.0.0',
        mode: 'manifest-bump',
        behind: true,
        canUpdate: true,
      }],
    }],
  };
  assert.equal(countUpdatableHarnesses(behindPayload), 1);
  const overviewHtml = renderHarnessVersionCardHtml(
    buildOverviewVersionModel(behindPayload, { lang: 'en' }),
    { t: stubT },
  );
  assert.match(overviewHtml, /update\(s\) available/);
  assert.match(overviewHtml, /Updates available/);
  const singleHtml = renderHarnessVersionCardHtml(
    buildHarnessVersionCardModel(behindPayload, 'sdk', { lang: 'en' }),
    { t: stubT, harnessLabel: 'SDK' },
  );
  assert.match(singleHtml, /can be updated upstream/i);
  assert.match(singleHtml, /bump the dependency/i);
});

test('dockerEnvironmentNote includes docker flag and notes', () => {
  const note = dockerEnvironmentNote(samplePayload, samplePayload.updateEnvironment, stubT);
  assert.match(note, /Docker/i);
  assert.match(note, /Custom note/);
});

test('rendered card DOM contract: check + refresh, no install update', () => {
  const model = buildHarnessVersionCardModel(samplePayload, 'sdk', { lang: 'en' });
  const html = renderHarnessVersionCardHtml(model, { t: stubT, harnessLabel: 'Cursor SDK' });
  const contract = verifyHarnessVersionCardDomContract(html);
  assert.deepEqual(contract.errors, [], contract.errors.join('; '));
  assert.match(html, /manifest-bump/);
  assert.match(html, /registry timeout/);
  assert.match(html, /Check for updates/);
  assert.match(html, /Refresh models/);
  assert.doesNotMatch(html, /Update CLI/i);
  assert.doesNotMatch(html, /data-action="update"/i);
});

test('overview card shows badge when updates exist', () => {
  const overview = buildOverviewVersionModel(samplePayload, { lang: 'en' });
  const html = renderHarnessVersionCardHtml(overview, { t: stubT });
  assert.match(html, /update\(s\) available/);
  assert.match(html, /data-action="check-updates"/);
});

test('codex refresh hint appears for codex harness', () => {
  const model = buildHarnessVersionCardModel({ harnesses: [{ harness: 'codex', packages: [] }] }, 'codex');
  const html = renderHarnessVersionCardHtml(model, { t: stubT });
  assert.match(html, /network/i);
});

test('update-packages action shows only for installable updates outside managed installs', () => {
  assert.equal(packageCanBeUpdated({ canUpdate: true, behind: true, latest: '2.0.0' }), true);
  assert.equal(packageCanBeUpdated({ canUpdate: false, behind: true, latest: '2.0.0' }), false);
  assert.equal(packageCanBeUpdated({ canUpdate: true, behind: false, latest: '2.0.0' }), false);
  assert.equal(packageCanBeUpdated({ canUpdate: true, behind: true, latest: '—' }), false);
  const local = { ...samplePayload, updateEnvironment: undefined };
  const html = renderHarnessVersionCardHtml(
    buildHarnessVersionCardModel(local, 'sdk', { lang: 'en' }),
    { t: stubT, harnessLabel: 'Cursor SDK' },
  );
  assert.match(html, /data-action="update-packages"/);
  assert.match(html, /Update packages/);
  assert.deepEqual(verifyHarnessVersionCardDomContract(html).errors, []);
  const busyHtml = renderHarnessVersionCardHtml(
    buildHarnessVersionCardModel(local, 'sdk', { lang: 'en' }),
    { t: stubT, busy: 'update' },
  );
  assert.match(busyHtml, /data-action="update-packages" disabled/);
  const dockerHtml = renderHarnessVersionCardHtml(
    buildHarnessVersionCardModel(samplePayload, 'sdk', { lang: 'en' }),
    { t: stubT },
  );
  assert.doesNotMatch(dockerHtml, /update-packages/);
  const overviewHtml = renderHarnessVersionCardHtml(buildOverviewVersionModel(local, { lang: 'en' }), { t: stubT });
  assert.doesNotMatch(overviewHtml, /update-packages/);
  assert.match(overviewHtml, /data-action="update-all"/);
  assert.match(overviewHtml, /Update all/);
  assert.deepEqual(verifyHarnessVersionCardDomContract(overviewHtml).errors, []);
});

test('overview and single cards render every update-job step state, progress bar, and restart banner', () => {
  const localPayload = {
    harnesses: [
      {
        harness: 'sdk',
        label: 'Cursor SDK',
        canUpdate: true,
        status: 'managed',
        packages: [{ name: '@cursor/sdk', installed: '1.0.0', latest: '1.1.0', behind: true, canUpdate: true }],
      },
      {
        harness: 'codex',
        label: 'Codex',
        canUpdate: true,
        status: 'managed',
        packages: [{ name: '@openai/codex-sdk', installed: '2.0.0', latest: '2.1.0', behind: true, canUpdate: true }],
      },
      {
        harness: 'claude',
        label: 'Claude',
        canUpdate: true,
        status: 'managed',
        packages: [{ name: '@anthropic-ai/sdk', installed: '0.1.0', latest: '0.2.0', behind: true, canUpdate: true }],
      },
      {
        harness: 'deepseek',
        label: 'DeepSeek',
        canUpdate: true,
        status: 'managed',
        packages: [{ name: '@deepseek-ai/dsh', installed: '0.1.0', latest: '0.2.0', behind: true, canUpdate: true }],
      },
    ],
  };

  assert.equal(collectUpdatablePackages(localPayload).length, 4);

  const runningJob = {
    jobId: 'job-ui-1',
    startedAt: '2026-10-08T10:00:00.000Z',
    finishedAt: null,
    steps: [
      { harness: 'sdk', status: 'done', targets: [{ name: '@cursor/sdk', from: '1.0.0', to: '1.1.0' }], error: null },
      { harness: 'codex', status: 'failed', targets: [{ name: '@openai/codex-sdk', from: '2.0.0', to: '2.1.0' }], error: 'line 1\nnpm ERR! ERESOLVE' },
      { harness: 'claude', status: 'running', targets: [{ name: '@anthropic-ai/sdk', from: '0.1.0', to: '0.2.0' }], error: null },
      { harness: 'deepseek', status: 'queued', targets: [{ name: '@deepseek-ai/dsh', from: '0.1.0', to: '0.2.0' }], error: null },
    ],
  };

  const summary = buildUpdateJobSummary(runningJob);
  assert.equal(summary.doneCount, 2);
  assert.equal(summary.total, 4);
  assert.equal(summary.running, true);
  assert.equal(summary.restartRequired, false);

  const overviewHtml = renderHarnessVersionCardHtml(
    buildOverviewVersionModel(localPayload, { lang: 'en', updateJob: runningJob }),
    { t: stubT, updateJob: runningJob },
  );
  assert.match(overviewHtml, /Updating packages: 2 \/ 4/);
  assert.match(overviewHtml, /data-step-status="done".*✓ 1\.1\.0/);
  assert.match(overviewHtml, /data-step-status="failed"[\s\S]*✗ npm ERR! ERESOLVE/);
  assert.match(overviewHtml, /data-step-status="running".*harness-version-indeterminate/);
  assert.match(overviewHtml, /data-step-status="queued".*Queued/);
  assert.match(overviewHtml, /data-action="update-all" disabled/);
  assert.doesNotMatch(overviewHtml, /data-action="restart-server"/);

  // Individual cards reflect queued and running and disable single update button.
  const claudeHtml = renderHarnessVersionCardHtml(
    buildHarnessVersionCardModel(localPayload, 'claude', { lang: 'en', updateJob: runningJob }),
    { t: stubT, harnessLabel: 'Claude', updateJob: runningJob },
  );
  assert.match(claudeHtml, /data-step-status="running"/);
  assert.match(claudeHtml, /harness-version-indeterminate/);
  assert.match(claudeHtml, /data-action="update-packages" disabled/);

  const deepseekHtml = renderHarnessVersionCardHtml(
    buildHarnessVersionCardModel(localPayload, 'deepseek', { lang: 'en', updateJob: runningJob }),
    { t: stubT, harnessLabel: 'DeepSeek', updateJob: runningJob },
  );
  assert.match(deepseekHtml, /data-step-status="queued"/);
  assert.match(deepseekHtml, /data-action="update-packages" disabled/);

  // Finished job with >=1 success shows restart banner + button.
  const finishedJob = {
    ...runningJob,
    finishedAt: '2026-10-08T10:02:00.000Z',
    steps: runningJob.steps.map((s) => (s.status === 'running' || s.status === 'queued' ? { ...s, status: 'done' } : s)),
  };
  const finishedHtml = renderHarnessVersionCardHtml(
    buildOverviewVersionModel(localPayload, { lang: 'en', updateJob: finishedJob }),
    { t: stubT, updateJob: finishedJob },
  );
  assert.match(finishedHtml, /Update finished: 4 \/ 4/);
  assert.match(finishedHtml, /data-action="restart-server"/);
  assert.match(finishedHtml, /Restart server/);

  // Finished job where all steps failed does NOT show restart banner.
  const allFailedJob = {
    ...finishedJob,
    steps: [{ harness: 'codex', status: 'failed', targets: [{ name: '@openai/codex-sdk', from: '2.0.0', to: '2.1.0' }], error: 'boom' }],
  };
  const allFailedHtml = renderHarnessVersionCardHtml(
    buildOverviewVersionModel(localPayload, { lang: 'en', updateJob: allFailedJob }),
    { t: stubT, updateJob: allFailedJob },
  );
  assert.doesNotMatch(allFailedHtml, /data-action="restart-server"/);
});

test('uninstalled Mistral SDK does not report updates available and renders Install in overview', () => {
  const mistralMissingPayload = {
    harnesses: [{
      harness: 'mistral',
      label: 'Mistral AI',
      status: 'missing',
      canUpdate: false,
      packages: [{
        name: '@mistralai/mistralai',
        installed: null,
        latest: '2.8.0',
        status: 'missing',
        behind: true,
        mode: 'npm-update',
        canUpdate: false,
      }],
    }],
  };

  assert.equal(packageHasNewerVersion(mistralMissingPayload.harnesses[0].packages[0]), false);
  assert.equal(harnessNeedsInstall(mistralMissingPayload.harnesses[0]), true);
  assert.equal(countUpdatableHarnesses(mistralMissingPayload), 0);

  const overview = buildOverviewVersionModel(mistralMissingPayload, { lang: 'en' });
  assert.equal(overview.updatableCount, 0);
  assert.equal(overview.harnesses[0].needsInstall, true);
  assert.equal(overview.harnesses[0].hasUpdates, false);

  const html = renderHarnessVersionCardHtml(overview, { t: stubT });
  assert.doesNotMatch(html, /Updates available/);
  assert.match(html, /data-action="install-mistral"/);
  assert.match(html, />Install</);
});
