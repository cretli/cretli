/**
 * Source-level wiring guards for the shutdown ordering.
 *
 * The manager tests cover behaviour; this pins the server wiring that the
 * acceptance criteria depend on: the synchronous OpenCode phase runs before the
 * browser/delegation teardown, the fatal paths reuse the same cleanup only in
 * production, and the restart script's hard-kill window stays above the manager
 * escalation budget.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXTERNAL_STOP_TOTAL_MS, EXTERNAL_STOP_PREPARE_MS } from '../lib/external-stop-budget.js';
import { SUPERVISOR_DEFAULTS, supervisorConfig } from '../lib/cretli-supervisor.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverSource = readFileSync(path.join(projectRoot, 'server.js'), 'utf8');

// --- phase order inside the shutdown handler --------------------------------
const beginIdx = serverSource.indexOf('beginProcessLifecycleStop(');
const finishIdx = serverSource.indexOf('await finishProcessLifecycleStop(');
const childBeginIdx = serverSource.indexOf('beginChildProcessShutdown()');
const childFinishIdx = serverSource.indexOf('finishChildProcessShutdown()');
const browserIdx = serverSource.indexOf('await browserManager.closeAll');
// The delegation teardown runs inside a timed shutdown step, alongside (not before) the browser close.
const delegationIdx = serverSource.indexOf('shutdownDelegationRuntime({ timeoutMs');
assert.ok(beginIdx > 0, 'server.js must call each provider processLifecycle.beginStop');
assert.ok(finishIdx > 0, 'server.js must await each provider processLifecycle.finishStop');
assert.ok(childBeginIdx > 0, 'server.js must call beginChildProcessShutdown');
assert.ok(childFinishIdx > 0, 'server.js must await finishChildProcessShutdown');
assert.ok(browserIdx > 0, 'server.js must close the browser');
assert.ok(delegationIdx > 0, 'server.js must shut the delegation runtime down');
assert.ok(
  beginIdx < childBeginIdx && childBeginIdx < finishIdx && finishIdx < childFinishIdx
    && childFinishIdx < browserIdx && browserIdx < delegationIdx,
  'both synchronous phases and both bounded phases must run before the browser and delegation teardown',
);
assert.ok(serverSource.includes('beginServerShutdown()'), 'new chat runs must be refused from phase 1');
assert.ok(serverSource.includes('beginDelegationShutdown()'), 'new delegations must be refused from phase 1');
assert.ok(serverSource.includes('registerServerDescendants()'), 'phase 1 must adopt SDK-managed harness descendants');
assert.ok(serverSource.includes('await runExternalStop({'), 'external stop must share one deadline across preparation and teardown');
assert.ok(serverSource.includes('return await (Number.isFinite(deadlineAt)'), 'shutdown step waits must be bounded by the deadline');
assert.ok(serverSource.includes("timedShutdownStep(signal, 'chat-state-flush'"), 'chat flush must use the deadline-bound step');
assert.ok(
  /try\s*\{\s*\n\s*registerServerDescendants\(\)/.test(serverSource),
  'descendant discovery must run in its own try block',
);
assert.ok(
  /registerServerDescendants\(\)[\s\S]*?\}\s*catch[\s\S]*?try\s*\{\s*\n\s*childPhaseOne = beginChildProcessShutdown\(\)/.test(serverSource),
  'beginChildProcessShutdown must run even when discovery throws',
);
assert.ok(serverSource.includes('installChildProcessSpawnTracking()'), 'server must register harness CLI children at spawn time');

// --- SIGKILL sweep and periodic discovery are wired at boot ------------------
const childSweepIdx = serverSource.indexOf('await reconcileChildProcessRegistry()');
const listenIdx = serverSource.indexOf('listenOnHosts(server');
assert.ok(childSweepIdx > 0, 'server.js must sweep the child-process registry at startup');
assert.ok(childSweepIdx < listenIdx, 'the child-process sweep must run before the server listens');
assert.ok(serverSource.includes('startChildProcessDiscovery()'), 'server.js must keep the registry close to the live descendants');

// --- fatal paths reuse the same cleanup, only in production -----------------
// The handler flag is IS_PROD widened by supervision (a supervisor restarts the process).
assert.match(serverSource, /const FATAL_TERMINATES = IS_PROD \|\| isSupervised\(\)/, 'the fatal flag must derive from IS_PROD');
assert.match(serverSource, /isProd: FATAL_TERMINATES/, 'the fatal handler must be wired to the production/supervised flag');
assert.match(
  serverSource,
  /fatalProcessShutdown = \(kind\) => \{[\s\S]*?shutdownDelegationAndExit\(kind, \{ exitCode: 1 \}\)/,
  'the production fatal path must run the shared cleanup',
);
assert.equal(
  (serverSource.match(/if \(outcome\.terminate && !outcome\.shutdownCalled\) process\.exit\(1\);/g) || []).length,
  2,
  'both fatal handlers must fall back to exit(1) only when the cleanup did not run',
);

// --- the shutdown intent is written only for a graceful, scheduled stop -----
assert.ok(
  serverSource.includes('resolveShutdownIntentReason('),
  'the server must decide the shutdown intent reason from the signal and the restart flag',
);
assert.match(
  serverSource,
  /const shutdownIntentReason = resolveShutdownIntentReason\(\{[\s\S]{0,200}?restartScheduled: resolveRestartScheduled\(\)/,
  'the intent reason must consult the explicit scheduled-restart flag, not the signal alone',
);
assert.match(
  serverSource,
  /if \(shutdownIntentReason && options\.externalStopIntentRecorded !== true\) recordShutdownIntent\(\{ signal, reason: shutdownIntentReason, source:/,
  'a non-graceful/fatal event must write no intent',
);
assert.ok(
  serverSource.indexOf('resolveShutdownIntentReason(') < finishIdx,
  'the intent is written in phase 1, before the bounded OpenCode teardown',
);

// --- the restart script window fits the escalation budget -------------------
const scriptSource = readFileSync(path.join(projectRoot, 'scripts/task-restart-server.sh'), 'utf8');
const sleepMatch = scriptSource.match(/kill \$\{OLD_PID\}[\s\S]*?sleep (\d+)/);
assert.ok(sleepMatch, 'task-restart-server.sh must wait between kill and kill -9');
const hardKillWindowMs = Number(sleepMatch[1]) * 1000;
assert.ok(
  hardKillWindowMs > EXTERNAL_STOP_TOTAL_MS,
  `restart window ${hardKillWindowMs}ms must exceed the external stop budget ${EXTERNAL_STOP_TOTAL_MS}ms`,
);
assert.ok(EXTERNAL_STOP_PREPARE_MS < EXTERNAL_STOP_TOTAL_MS);
assert.ok(EXTERNAL_STOP_TOTAL_MS + 3000 <= SUPERVISOR_DEFAULTS.stopTimeoutMs,
  'supervisor escalation must leave a margin after the whole external stop');
assert.ok(EXTERNAL_STOP_TOTAL_MS + 3000 <= supervisorConfig({ CRETLI_SUPERVISOR_STOP_TIMEOUT_MS: '1' }).stopTimeoutMs,
  'configured stop timeout must preserve the same margin');
assert.ok(hardKillWindowMs < 45_000, 'external stop must fit the installed systemd stop window');
const helperSource = readFileSync(path.join(projectRoot, 'scripts/restart-server-helper.js'), 'utf8');
const helperTimeout = Number(helperSource.match(/const STOP_TIMEOUT_MS = ([\d_]+);/)?.[1].replaceAll('_', ''));
assert.ok(helperTimeout >= hardKillWindowMs, 'UI restart helper must wait for the interrupt and flush phases');
const forceTimeout = Number(helperSource.match(/const FORCE_STOP_TIMEOUT_MS = ([\d_]+);/)?.[1].replaceAll('_', ''));
const responseGrace = Number(helperSource.match(/const RESPONSE_GRACE_MS = ([\d_]+);/)?.[1].replaceAll('_', ''));
assert.ok(helperTimeout + forceTimeout + responseGrace < 45_000, 'UI helper budget must fit the installed stop window');

console.log('server-shutdown-wiring.test.js OK');
