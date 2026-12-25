// Worker thread for the stall watchdog. Watches a heartbeat counter written by
// the main thread; on a stale heartbeat it profiles the main thread through the
// inspector and posts a summary back. See stall-watchdog.js for the contract.
import { parentPort, workerData } from 'node:worker_threads';
import inspector from 'node:inspector';
import fs from 'node:fs';
import path from 'node:path';
import { createStallProbe } from './main-thread-probe.js';
import { summarizeProfile } from './cpu-profile-summary.js';
import { createCooldownGate } from './stall-watchdog.js';

const { sab, thresholdMs, profileMs, cooldownMs, checkMs, repoRoot, heartbeatFile } = workerData;
const { earlyThresholdMs = 0, earlyCooldownMs = 300000 } = workerData;
const earlyGate = createCooldownGate({ cooldownMs: earlyCooldownMs, now: () => performance.now() });
const beat = new Int32Array(sab, 0, 1);
const gate = createCooldownGate({ cooldownMs, now: () => Date.now() });
/** Native-stall evidence, written by this thread while the main one is still blocked. */
const probe = createStallProbe({ file: heartbeatFile ? path.join(path.dirname(heartbeatFile), 'server-stall-probe.jsonl') : '' });

let lastBeat = Atomics.load(beat, 0);
let lastChange = Date.now();
let busy = false;

function post(msg) {
  parentPort.postMessage(msg);
}

function profileMain() {
  return new Promise((resolve, reject) => {
    const session = new inspector.Session();
    try {
      session.connectToMainThread();
    } catch (e) {
      reject(e);
      return;
    }
    const done = (err, result) => {
      try {
        session.disconnect();
      } catch {
        // ignore
      }
      if (err) reject(err);
      else resolve(result);
    };
    session.post('Profiler.enable', (e1) => {
      if (e1) return done(e1);
      session.post('Profiler.start', (e2) => {
        if (e2) return done(e2);
        setTimeout(() => {
          session.post('Profiler.stop', (e3, res) => done(e3, res?.profile));
        }, profileMs);
      });
    });
  });
}

/** Stalls longer than this always get a fresh profile, even inside the cooldown window. */
// Overridable through workerData for tests.
const LONG_STALL_MS = workerData.longStallMs ?? 10000;
const REPEAT_PROFILE_MS = workerData.repeatProfileMs ?? 30000;
const MAX_STALL_PROFILES = workerData.maxStallProfiles ?? 8;

/** Heartbeat stall in progress: one report is posted when the main thread is free again. */
let stall = null;

function maybePost(s) {
  // Only post once the stall has ended: the report must carry the real total duration.
  if (s.posted || s.busy || !s.samples.length || s.endedMs == null) return;
  s.posted = true;
  post({
    type: s.diagnosticOnly ? 'early-profile' : 'stall',
    reason: s.reason,
    // Real blocked->unblocked time.
    stalledForMs: s.endedMs,
    summary: s.samples[0].summary,
    samples: s.samples,
    profileMs,
    detectedAt: s.samples[0].at,
    startedAt: new Date(s.startedAt).toISOString(),
    profiledLong: s.samples.length > 1,
  });
}

async function profileInto(s, force) {
  if (s.busy || busy || (!force && !gate.tryEnter())) return false;
  busy = true;
  s.busy = true;
  try {
    const profile = await profileMain();
    s.samples.push({ at: new Date().toISOString(), summary: summarizeProfile(profile, { repoRoot, topN: 5 }) });
  } catch (error) {
    post({ type: 'error', reason: s.reason, stalledForMs: s.endedMs ?? 0, message: String(error?.message || error) });
  } finally {
    busy = false;
    s.busy = false;
  }
  maybePost(s);
  return true;
}

/** Probe-triggered report: the probe supplies the duration, so post right after profiling. */
async function onTrigger(reason, stalledForMs) {
  if (busy || !gate.tryEnter()) return;
  busy = true;
  try {
    const profile = await profileMain();
    const summary = summarizeProfile(profile, { repoRoot });
    post({ type: 'stall', reason, stalledForMs, summary, profileMs, detectedAt: new Date().toISOString() });
  } catch (error) {
    post({ type: 'error', reason, stalledForMs, message: String(error?.message || error) });
  } finally {
    busy = false;
  }
}

parentPort.on('message', (m) => {
  if (m?.type === 'trigger') void onTrigger(m.reason || 'probe', m.stalledForMs || 0);
});

let lastWrite = 0;
/** Worker-side liveness for the supervisor: keeps beating while the main loop is blocked. */
function writeHeartbeat(now, cur) {
  if (!heartbeatFile || now - lastWrite < 2000) return;
  lastWrite = now;
  try {
    fs.writeFileSync(heartbeatFile, JSON.stringify({ at: now, tasks: cur, mainStalledMs: now - lastChange }));
  } catch { /* diagnostic only */ }
}

setInterval(() => {
  const now = Date.now();
  const cur = Atomics.load(beat, 0);
  writeHeartbeat(now, cur);
  if (cur !== lastBeat) {
    if (stall) {
      // Main thread is back: now the full duration of the stall is known.
      stall.endedMs = now - lastChange;
      maybePost(stall);
      stall = null;
    }
    lastBeat = cur;
    lastChange = now;
    return;
  }
  const stale = now - lastChange;
  probe.sample(stale);
  if (!stall) {
    const diagnosticOnly = stale <= thresholdMs;
    if (diagnosticOnly && (!earlyThresholdMs || stale < earlyThresholdMs || busy || !earlyGate.tryEnter())) return;
    stall = {
      reason: 'heartbeat', startedAt: lastChange, samples: [], busy: false, posted: false,
      nextSampleAt: lastChange + LONG_STALL_MS, diagnosticOnly,
    };
    void profileInto(stall, diagnosticOnly);
    return;
  }
  if (stale <= thresholdMs) return;
  // Reuse the early capture only if this incident passes the normal cooldown.
  if (stall.diagnosticOnly && !stall.checkedIncident) {
    stall.checkedIncident = true;
    if (gate.tryEnter()) {
      stall.diagnosticOnly = false;
      if (!stall.busy && !stall.samples.length) void profileInto(stall, true);
    }
  }
  if (stale > LONG_STALL_MS && now >= stall.nextSampleAt && stall.samples.length < MAX_STALL_PROFILES && !stall.busy && !busy) {
    // Sample on the worker clock; inspector callbacks can run while main JS is blocked.
    stall.diagnosticOnly = false;
    stall.nextSampleAt = now + REPEAT_PROFILE_MS;
    void profileInto(stall, true);
  }
}, checkMs);

post({ type: 'ready' });
