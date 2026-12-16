/**
 * Server health states of the connection dialog and the reload rule of the inline
 * boot overlay in public/index.html (run in a vm with a fake clock).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import {
  BUSY_CAUSE,
  HEALTH_TIMEOUT_MS,
  SERVER_STATE,
  SLOW_RESPONSE_MS,
  classifyHealthProbe,
  createHealthPoller,
  createHealthSession,
  probeServerHealth,
  resolveTerminalRowStatus,
} from '../app_front/features/connection/serverHealthState.js';

const ok = (extra = {}) => ({ ok: true, lifecycle: { state: 'ready', phase: '' }, ...extra });
const stateOf = (probe) => classifyHealthProbe(probe).state;

assert.equal(stateOf({ health: ok(), durationMs: 20 }), SERVER_STATE.available);
assert.equal(stateOf({ health: ok(), durationMs: SLOW_RESPONSE_MS }), SERVER_STATE.busy);
assert.equal(stateOf({ health: ok({ eventLoopLagMs: { p50: 10, p99: 3300, max: 4000 } }), durationMs: 20 }), SERVER_STATE.busy);
// The cause says why: a slow answer wins over stalls; stalls alone report the delay.
{
  const stalls = classifyHealthProbe({ health: ok({ eventLoopLagMs: { p99: 3997 } }), durationMs: 250 });
  assert.deepEqual([stalls.state, stalls.cause, stalls.lagMs], [SERVER_STATE.busy, BUSY_CAUSE.stalls, 3997]);
  const slow = classifyHealthProbe({ health: ok({ eventLoopLagMs: { p99: 3997 } }), durationMs: SLOW_RESPONSE_MS });
  assert.equal(slow.cause, BUSY_CAUSE.slow);
  assert.equal(classifyHealthProbe({ health: ok(), durationMs: 20 }).cause, '');
}
assert.deepEqual(
  classifyHealthProbe({ health: ok({ lifecycle: { state: 'booting', phase: 'history' } }), durationMs: 4000 }),
  { state: SERVER_STATE.starting, phase: 'history', durationMs: 4000, cause: '', lagMs: 0 },
);
assert.equal(stateOf({ health: ok({ lifecycle: { state: 'stopping' } }) }), SERVER_STATE.stopping);
assert.equal(stateOf({ timedOut: true, durationMs: HEALTH_TIMEOUT_MS }), SERVER_STATE.notResponding);
assert.equal(stateOf({ health: null }), SERVER_STATE.unreachable);
assert.equal(stateOf({ health: { ok: false } }), SERVER_STATE.unreachable);

assert.equal(resolveTerminalRowStatus(undefined, 'disconnected'), 'notOpened');
assert.equal(resolveTerminalRowStatus({}, 'disconnected'), 'notOpened');
assert.equal(resolveTerminalRowStatus({ _connectionStatus: 'disconnected' }, 'disconnected'), 'disconnected');
assert.equal(resolveTerminalRowStatus({ _connectionStatus: 'connected' }, 'connected'), 'connected');

// Reopening after a restart shows nothing from the previous opening.
{
  let clock = 1000;
  const session = createHealthSession({ now: () => clock });
  session.record({ health: ok({ startedAt: 10 }), durationMs: 20 });
  assert.deepEqual([session.answeredAt, session.startedAt, session.silentSinceAt], [1000, 10, 0]);
  // Within one opening a silent server keeps the last answer.
  clock = 5000;
  session.record({ timedOut: true });
  assert.deepEqual([session.probe.state, session.answeredAt, session.startedAt, session.silentSinceAt], [SERVER_STATE.notResponding, 1000, 10, 1000]);
  clock = 8000;
  session.record({ timedOut: true });
  assert.equal(session.silentSinceAt, 1000, 'retries retain the first missed-answer time');
  session.reset();
  assert.deepEqual([session.probe, session.answeredAt, session.startedAt, session.silentSinceAt], [null, 0, 0, 8000]);
  session.record({ health: null });
  assert.deepEqual([session.answeredAt, session.startedAt], [0, 0]);

  // The panel resets on open and keeps no health timing of its own.
  const panel = readFileSync(new URL('../app_front/features/connection/views/connectionStatusPanel.js', import.meta.url), 'utf8');
  assert.match(panel, /dialogEl\.show\(\);\s*session\.reset\(\);[\s\S]*?refreshPanelData\(\);/);
  assert.doesNotMatch(panel, /lastAnswerAt|lastProbe/);
}

// The client timeout aborts the request; a network error is not a timeout.
{
  let signal = null;
  const hung = await probeServerHealth((s) => { signal = s; return new Promise(() => {}); }, { timeoutMs: 10 });
  assert.equal(hung.timedOut, true);
  assert.equal(signal.aborted, true);
  const failed = await probeServerHealth(() => Promise.reject(new TypeError('fetch failed')));
  assert.equal(failed.timedOut, false);
  assert.equal(failed.health, null);
  const answered = await probeServerHealth(async () => ok());
  assert.equal(answered.health.ok, true);
}

// The poller never overlaps requests, also across a stop/start during a request.
{
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
  const pending = [];
  const results = [];
  const poller = createHealthPoller({
    probe: () => new Promise((resolve) => pending.push(resolve)),
    onResult: (value) => results.push(value),
    intervalMs: 1,
  });
  poller.start();
  poller.start();
  await tick();
  assert.equal(pending.length, 1);
  poller.stop();
  poller.start();
  assert.equal(pending.length, 1);
  pending[0]('stale');
  await tick();
  assert.deepEqual(results, []);
  assert.equal(pending.length, 2);
  pending[1]('fresh');
  await tick();
  assert.deepEqual(results, ['fresh']);
  assert.equal(pending.length, 3);
  poller.stop();
  pending[2]('late');
  await tick();
  assert.deepEqual(results, ['fresh']);
  assert.equal(pending.length, 3);
}

// Boot overlay in public/index.html.
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const overlayScript = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map((match) => match[1])
  .find((source) => source.includes('boot-failure-status'));
assert.ok(overlayScript, 'boot overlay script not found');
assert.ok(overlayScript.includes(`HEALTH_TIMEOUT_MS = ${HEALTH_TIMEOUT_MS};`));
assert.ok(overlayScript.includes(`SLOW_RESPONSE_MS = ${SLOW_RESPONSE_MS};`));

// The reload control must paint feedback before checking reachability, and a
// stalled server must leave the current page and dialog available.
{
  const panel = readFileSync(new URL('../app_front/features/connection/views/connectionStatusPanel.js', import.meta.url), 'utf8');
  const source = panel.slice(panel.indexOf('async function onReloadPageClick()'), panel.indexOf('/**\n * Opens the connection status dialog'));
  assert.ok(source.startsWith('async function onReloadPageClick()'));
  const button = { disabled: false, textContent: '' };
  const message = { hidden: true, textContent: '' };
  let reloads = 0;
  let answer;
  const sandbox = {
    reloadPending: false,
    document: { getElementById: (id) => id === 'connection-status-reload' ? button : message },
    location: { reload() { reloads += 1; } },
    t: (key) => key,
    setTimeout,
    probeServerHealth: () => new Promise((resolve) => { answer = resolve; }),
    cretliApiFetch: () => {},
  };
  const click = vm.runInNewContext(`${source}\nonReloadPageClick`, sandbox);
  const failedClick = click();
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, 'connectionStatus.reloading');
  assert.equal(message.hidden, false);
  assert.equal(message.textContent, 'connectionStatus.reloadChecking');
  await new Promise((resolve) => setTimeout(resolve, 5));
  answer({ health: null, timedOut: true });
  await failedClick;
  assert.equal(reloads, 0);
  assert.equal(button.disabled, false);
  assert.equal(message.textContent, 'connectionStatus.reloadNoAnswer');
  const successfulClick = click();
  await new Promise((resolve) => setTimeout(resolve, 5));
  answer({ health: ok(), timedOut: false });
  await successfulClick;
  assert.equal(reloads, 1);
  assert.equal(message.textContent, 'connectionStatus.reloadingPage');
}

/** Runs the overlay with a bundle that failed to load; `answers` are consumed one per request. */
async function runOverlay(answers) {
  let now = 0;
  let nextId = 0;
  const timers = new Map();
  const statuses = [];
  let reloads = 0;
  let requests = 0;
  const setTimer = (fn, ms = 0) => {
    nextId += 1;
    timers.set(nextId, { at: now + ms, fn });
    return nextId;
  };
  const element = () => ({ hidden: true, textContent: '', style: {}, setAttribute() {}, removeAttribute() {}, addEventListener() {} });
  const elements = new Map();
  const status = element();
  Object.defineProperty(status, 'textContent', { set: (value) => { statuses.push(value); } });
  elements.set('boot-failure-status', status);
  const storage = new Map();
  const sandbox = {
    window: {
      AbortController,
      location: { pathname: '/', search: '', reload: () => { reloads += 1; } },
      sessionStorage: {
        getItem: (key) => storage.get(key) ?? null,
        setItem: (key, value) => storage.set(key, value),
        removeItem: (key) => storage.delete(key),
      },
    },
    document: {
      documentElement: { style: {} },
      getElementById: (id) => {
        if (!elements.has(id)) elements.set(id, element());
        return elements.get(id);
      },
    },
    AbortController,
    Date: { now: () => now },
    setTimeout: setTimer,
    clearTimeout: (id) => timers.delete(id),
    fetch: () => {
      const answer = answers[Math.min(requests, answers.length - 1)];
      requests += 1;
      if (answer === 'hang') return new Promise(() => {});
      if (answer === 'network') return Promise.reject(new TypeError('fetch failed'));
      const body = ok(answer === 'booting' ? { lifecycle: { state: 'booting' } } : {});
      const response = { ok: true, json: async () => body };
      if (answer !== 'slow') return Promise.resolve(response);
      return new Promise((resolve) => setTimer(() => resolve(response), SLOW_RESPONSE_MS));
    },
  };
  vm.runInNewContext(overlayScript, sandbox);
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  /** Advances the fake clock until the given number of requests settled or a reload happened. */
  async function run(requestCount) {
    for (let step = 0; step < 200; step += 1) {
      await settle();
      if (reloads > 0) break;
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || requests > requestCount) break;
      timers.delete(next[0]);
      now = next[1].at;
      next[1].fn();
    }
  }
  await run(answers.length);
  return { reloads, requests, statuses };
}

{
  const hung = await runOverlay(['hang']);
  assert.equal(hung.reloads, 0);
  assert.ok(hung.statuses.some((text) => /not responding \(it may be busy\)/.test(text)));
  assert.ok(!hung.statuses.some((text) => /unreachable/.test(text)));

  const offline = await runOverlay(['network']);
  assert.equal(offline.reloads, 0);
  assert.ok(offline.statuses.some((text) => /unreachable/.test(text)));
  assert.ok(!offline.statuses.some((text) => /not responding/.test(text)));

  const twice = await runOverlay(['fast', 'fast']);
  assert.equal(twice.reloads, 1);
  assert.equal(twice.requests, 2);

  // Anything between two fast answers restarts the count.
  for (const breaker of ['slow', 'hang', 'network', 'booting']) {
    const interrupted = await runOverlay(['fast', breaker, 'fast', breaker]);
    assert.equal(interrupted.reloads, 0, `reloaded despite ${breaker}`);
    const recovered = await runOverlay(['fast', breaker, 'fast', 'fast']);
    assert.equal(recovered.reloads, 1, `no reload after ${breaker}`);
    assert.equal(recovered.requests, 4);
  }
}

console.log('connection-server-health: ok');
