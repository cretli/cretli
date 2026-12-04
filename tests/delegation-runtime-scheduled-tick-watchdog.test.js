/**
 * The stuck-heartbeat watchdog must be reachable from the scheduled tick: the
 * heartbeat is awaited inside the tick, so a hung pass keeps `tickInFlight`
 * set. After the stuck window the next scheduled tick runs the coalesced
 * heartbeat, which abandons the hung pass; health reports the hung tick.
 */
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';

process.env.CRETLI_WATCHER_HEARTBEAT_STUCK_MS = '1000';
process.env.CRETLI_WATCHER_HEARTBEAT_MIN_INTERVAL_MS = '0';
const {
  runDelegationRuntimeScheduledTickForTest,
  runWorkspaceWatcherHeartbeatSafely,
  resetWorkspaceWatcherHeartbeatThrottle,
  isDelegationRuntimeTickHung,
} = await import('../lib/delegation-runtime-worker.js');
const { DELEGATION_TICK_HUNG_MS } = await import('../lib/delegation-status.js');
const { registerHealthRoutes } = await import('../lib/routes/health-routes.js');

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

test('scheduled tick reaches the stuck-heartbeat watchdog while a tick hangs', async () => {
  resetWorkspaceWatcherHeartbeatThrottle();
  let passes = 0;
  let releaseHung = () => {};
  const hungPass = () => { passes += 1; return new Promise((resolve) => { releaseHung = resolve; }); };
  const quickPass = async () => { passes += 1; };
  // A store tick whose heartbeat pass never settles, like tickDelegationRuntime's finally.
  const hungTick = () => runWorkspaceWatcherHeartbeatSafely(undefined, {}, true, hungPass);

  const first = runDelegationRuntimeScheduledTickForTest({ tick: hungTick, heartbeatPasses: quickPass });
  await sleep(10);
  assert.equal(passes, 1, 'the hung pass started');
  assert.equal(isDelegationRuntimeTickHung(), false, 'not hung yet');

  await runDelegationRuntimeScheduledTickForTest({ tick: hungTick, heartbeatPasses: quickPass });
  assert.equal(passes, 1, 'inside the stuck window a scheduled tick still returns early');

  await sleep(1100);
  await runDelegationRuntimeScheduledTickForTest({ tick: hungTick, heartbeatPasses: quickPass });
  assert.equal(passes, 2, 'past the stuck window the scheduled tick replaces the hung pass');

  await runDelegationRuntimeScheduledTickForTest({ tick: hungTick, heartbeatPasses: quickPass });
  assert.equal(passes, 3, 'the watcher keeps ticking while the store tick is still stuck');

  // Health flags the hung tick past the hung window; /api/health exposes it.
  assert.equal(isDelegationRuntimeTickHung(Date.now() + DELEGATION_TICK_HUNG_MS + 1), true);
  const routes = new Map();
  registerHealthRoutes(/** @type {any} */ ({ get: (p, h) => routes.set(p, h) }), /** @type {any} */ ({
    serverInstanceToken: 't', serverStartedAt: 0,
  }));
  let body = null;
  routes.get('/api/health')({}, { json: (payload) => { body = payload; } });
  assert.equal(typeof body.delegationRuntime.hungTick, 'boolean');

  releaseHung();
  await first;
  assert.equal(isDelegationRuntimeTickHung(Date.now() + DELEGATION_TICK_HUNG_MS + 1), false, 'cleared once the tick settles');
  await runDelegationRuntimeScheduledTickForTest({ tick: async () => {}, heartbeatPasses: quickPass });
});
