/**
 * Unit tests for the background harness package update job queue and routes.
 */
import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import {
  createHarnessUpdateJobManager,
  formatUpdateErrorTail,
} from '../lib/harness-update-job.js';
import { registerHarnessVersionsRoutes } from '../lib/routes/harness-versions-routes.js';

const sampleInventory = {
  harnesses: [{
    harness: 'claude',
    installPrefix: 'optional-packages/claude-agent-sdk',
    packages: [
      { name: '@acme/agent-sdk', installed: '0.3.1', latest: '0.3.9', declaredSpec: '0.3.1', canUpdate: true, status: 'managed' },
    ],
  }, {
    harness: 'codex',
    packages: [
      { name: '@acme/codex-sdk', installed: '1.0.0', latest: '1.2.0', declaredSpec: '^1.0.0', canUpdate: true, status: 'managed' },
    ],
  }, {
    harness: 'deepseek',
    packages: [
      { name: '@acme/deepseek-sdk', installed: '0.1.0', latest: '0.2.0', declaredSpec: '^0.1.0', canUpdate: true, status: 'managed' },
    ],
  }],
};

const samplePlans = [
  {
    harness: 'claude',
    installPrefix: 'optional-packages/claude-agent-sdk',
    targets: [{ name: '@acme/agent-sdk', from: '0.3.1', to: '0.3.9', exact: true }],
  },
  {
    harness: 'codex',
    installPrefix: '',
    targets: [{ name: '@acme/codex-sdk', from: '1.0.0', to: '1.2.0', exact: false }],
  },
  {
    harness: 'deepseek',
    installPrefix: '',
    targets: [{ name: '@acme/deepseek-sdk', from: '0.1.0', to: '0.2.0', exact: false }],
  },
];

test('queue runs steps sequentially, emits snapshots, and refreshes inventory once at the end', async () => {
  const broadcasts = [];
  const applied = [];
  const inventoryCalls = [];
  let tick = 0;

  const manager = createHarnessUpdateJobManager({
    idFactory: () => 'job-seq-1',
    now: () => new Date(1_700_000_000_000 + (++tick) * 1000),
    broadcast: (snap) => broadcasts.push(snap),
    applyUpdate: async (plan) => {
      applied.push(plan.harness);
    },
  });

  const started = manager.startJob({
    plans: samplePlans,
    projectRoot: '/srv/app',
    inventory: async (opts) => {
      inventoryCalls.push(opts);
      return { harnesses: [] };
    },
  });
  assert.equal(started.ok, true);
  assert.equal(started.job.jobId, 'job-seq-1');
  assert.equal(started.job.finishedAt, null);
  assert.deepEqual(started.job.steps.map((s) => s.status), ['queued', 'queued', 'queued']);

  const outcome = await started.done;
  assert.deepEqual(applied, ['claude', 'codex', 'deepseek']);
  assert.deepEqual(inventoryCalls, [{ persist: true, check: true, force: true }]);
  assert.ok(outcome.job.finishedAt);
  assert.deepEqual(outcome.job.steps.map((s) => s.status), ['done', 'done', 'done']);
  assert.equal(manager.isRunning(), false);
  assert.equal(manager.isBusy(), false);
  assert.equal(manager.getSnapshot()?.jobId, 'job-seq-1');
  // Initial queued + 2 per step (running + done) + final finishedAt
  assert.equal(broadcasts.length, 1 + samplePlans.length * 2 + 1);
  assert.equal(broadcasts[1].steps[0].status, 'running');
  assert.equal(broadcasts[2].steps[0].status, 'done');
  assert.ok(broadcasts.at(-1).finishedAt);
});

test('queue records middle step failure with stderr tail and continues remaining steps', async () => {
  const applied = [];
  const inventoryCalls = [];
  const longStderr = `${'x'.repeat(5000)}\nnpm ERR! ERESOLVE could not resolve`;

  const manager = createHarnessUpdateJobManager({
    idFactory: () => 'job-mid-fail',
    applyUpdate: async (plan) => {
      applied.push(plan.harness);
      if (plan.harness === 'codex') {
        throw new Error(longStderr);
      }
    },
  });

  const started = manager.startJob({
    plans: samplePlans,
    projectRoot: '/srv/app',
    inventory: async (opts) => {
      inventoryCalls.push(opts);
      return { harnesses: [] };
    },
  });
  assert.equal(started.ok, true);
  const outcome = await started.done;

  assert.deepEqual(applied, ['claude', 'codex', 'deepseek']);
  assert.deepEqual(outcome.job.steps.map((s) => s.status), ['done', 'failed', 'done']);
  assert.match(outcome.job.steps[1].error, /ERESOLVE could not resolve/);
  assert.ok(outcome.job.steps[1].error.length <= 4000);
  assert.equal(outcome.job.steps[0].error, null);
  assert.equal(outcome.job.steps[2].error, null);
  assert.deepEqual(inventoryCalls, [{ persist: true, check: true, force: true }]);
  assert.equal(formatUpdateErrorTail(''), 'npm install failed');
});

test('queue enforces single active job and shared external lock with 409', async () => {
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });

  const manager = createHarnessUpdateJobManager({
    applyUpdate: async () => { await firstGate; },
  });

  // External lock blocks startJob.
  assert.equal(manager.tryAcquireLock(), true);
  assert.equal(manager.tryAcquireLock(), false);
  const blockedByExternal = manager.startJob({ plans: [samplePlans[0]], projectRoot: '/srv/app' });
  assert.equal(blockedByExternal.ok, false);
  assert.equal(blockedByExternal.status, 409);
  manager.releaseLock();

  // Active job blocks another startJob and tryAcquireLock.
  const started = manager.startJob({ plans: [samplePlans[0]], projectRoot: '/srv/app' });
  assert.equal(started.ok, true);
  assert.equal(manager.tryAcquireLock(), false);
  const second = manager.startJob({ plans: [samplePlans[1]], projectRoot: '/srv/app' });
  assert.equal(second.ok, false);
  assert.equal(second.status, 409);

  releaseFirst();
  await started.done;
  assert.equal(manager.isBusy(), false);
  assert.equal(manager.tryAcquireLock(), true);
  manager.releaseLock();
});

/**
 * @param {object} ctx
 * @param {(base: string) => Promise<void>} run
 */
async function withApp(ctx, run, middleware = null) {
  const app = express();
  app.use(express.json());
  if (middleware) app.use(middleware);
  registerHarnessVersionsRoutes(app, ctx);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('POST /api/harness/packages/update-all returns jobId immediately, reports activeDelegations, locks 409, and GET returns state', async () => {
  let releaseNpm;
  const npmGate = new Promise((resolve) => { releaseNpm = resolve; });
  const npmSpecs = [];
  const broadcasts = [];
  const inventoryCalls = [];

  const ctx = {
    projectRoot: '/srv/app',
    isManagedInstall: () => false,
    countActiveDelegations: () => 2,
    broadcastJob: (snap) => broadcasts.push(snap),
    inventory: async (opts) => {
      inventoryCalls.push(opts);
      return sampleInventory;
    },
    runNpm: async (command) => {
      npmSpecs.push(command.args.at(-1));
      if (npmSpecs.length === 1) await npmGate;
    },
  };

  await withApp(ctx, async (base) => {
    const initial = await (await fetch(`${base}/api/harness/packages/update-job`)).json();
    assert.equal(initial.ok, true);
    assert.equal(initial.job, null);
    assert.equal(initial.activeDelegations, 2);

    const startRes = await fetch(`${base}/api/harness/packages/update-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(startRes.status, 200);
    const startBody = await startRes.json();
    assert.equal(startBody.ok, true);
    assert.ok(startBody.jobId);
    assert.equal(startBody.activeDelegations, 2);
    assert.equal(startBody.job.steps.length, 3);

    // Concurrent update-all and single update both return 409 while the job runs.
    const dupAll = await fetch(`${base}/api/harness/packages/update-all`, { method: 'POST' });
    assert.equal(dupAll.status, 409);
    const dupSingle = await fetch(`${base}/api/harness/packages/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ harness: 'codex' }),
    });
    assert.equal(dupSingle.status, 409);

    // GET while running returns active job.
    const during = await (await fetch(`${base}/api/harness/packages/update-job`)).json();
    assert.equal(during.job.jobId, startBody.jobId);
    assert.equal(during.job.finishedAt, null);

    releaseNpm();
    // Wait until finishedAt appears via GET polling.
    let finalJob = null;
    for (let i = 0; i < 40; i += 1) {
      const snap = await (await fetch(`${base}/api/harness/packages/update-job`)).json();
      if (snap.job?.finishedAt) {
        finalJob = snap.job;
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(finalJob, 'expected job to finish');
    assert.deepEqual(finalJob.steps.map((s) => s.status), ['done', 'done', 'done']);
    assert.deepEqual(npmSpecs, ['@acme/agent-sdk@0.3.9', '@acme/codex-sdk@1.2.0', '@acme/deepseek-sdk@0.2.0']);
    assert.deepEqual(inventoryCalls.at(-1), { persist: true, check: true, force: true });
    assert.ok(broadcasts.some((snap) => Boolean(snap.finishedAt)));
  });
});

test('POST /api/harness/packages/update-all and GET /update-job reject restricted callers and managed installs', async () => {
  const baseCtx = {
    projectRoot: '/srv/app',
    inventory: async () => sampleInventory,
    runNpm: async () => {},
  };
  await withApp({ ...baseCtx, isManagedInstall: () => true }, async (base) => {
    const managed = await fetch(`${base}/api/harness/packages/update-all`, { method: 'POST' });
    assert.equal(managed.status, 409);
  });
  await withApp(
    { ...baseCtx, isManagedInstall: () => false },
    async (base) => {
      const postRes = await fetch(`${base}/api/harness/packages/update-all`, { method: 'POST' });
      assert.equal(postRes.status, 403);
      const getRes = await fetch(`${base}/api/harness/packages/update-job`);
      assert.equal(getRes.status, 403);
    },
    (req, _res, next) => { req.widgetAccess = true; next(); },
  );
});
