/**
 * Aggregates GUI Use measurement trials (docs/gui-use-measurement.md).
 *
 * `node tests/fixtures/gui-use/aggregate.mjs <trials.jsonl>` prints the groups.
 */

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const MIN_TRIALS = 20;
export const DEADLINE_MS = 60_000;
export const SCENARIOS = ['S1', 'S2', 'S3', 'S4', 'S5'];
export const PLATFORMS = ['chrome', 'android-emulator', 'android-phone'];
export const PATHS = ['old', 'new'];
export const OUTCOMES = ['completed', 'failed', 'timeout', 'n-a'];
export const COUNTERS = ['mcpCalls', 'screenshotCalls', 'fleetCalls', 'adbProcesses', 'mcpResultBytes', 'wrongInputs'];

/** Nearest-rank percentile; null for an empty sample. */
export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

export function validateTrial(trial) {
  const require = (ok, field) => { if (!ok) throw new Error(`invalid trial field: ${field}`); };
  require(trial && typeof trial === 'object', 'record');
  require(SCENARIOS.includes(trial.scenario), 'scenario');
  require(PLATFORMS.includes(trial.platform), 'platform');
  require(PATHS.includes(trial.path), 'path');
  require(typeof trial.trialId === 'string' && trial.trialId, 'trialId');
  require(typeof trial.profile === 'string' && trial.profile, 'profile');
  require(OUTCOMES.includes(trial.outcome), 'outcome');
  if (trial.outcome === 'n-a') {
    require(typeof trial.naReason === 'string' && trial.naReason, 'naReason');
    // Only the old path may lack a function; the new one has to pass.
    require(trial.path === 'old', 'outcome');
    return trial;
  }
  require(Number.isFinite(trial.durationMs) && trial.durationMs >= 0, 'durationMs');
  require(trial.outcome !== 'completed' || trial.durationMs <= DEADLINE_MS, 'durationMs');
  for (const counter of COUNTERS) require(Number.isInteger(trial[counter]) && trial[counter] >= 0, counter);
  return trial;
}

/** Groups by scenario, platform and path. Failures and timeouts stay in the sample. */
export function aggregateTrials(trials) {
  const groups = new Map();
  const ids = new Set();
  for (const trial of trials) {
    validateTrial(trial);
    if (ids.has(trial.trialId)) throw new Error(`duplicate trialId: ${trial.trialId}`);
    ids.add(trial.trialId);
    const key = `${trial.scenario}|${trial.platform}|${trial.path}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(trial);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([key, records]) => {
    const [scenario, platform, path] = key.split('|');
    const measured = records.filter((trial) => trial.outcome !== 'n-a');
    const durations = measured.filter((trial) => trial.outcome === 'completed').map((trial) => trial.durationMs);
    const profiles = [...new Set(records.map((trial) => trial.profile))];
    const count = (outcome) => records.filter((trial) => trial.outcome === outcome).length;
    return {
      scenario,
      platform,
      path,
      profiles,
      trials: measured.length,
      completed: durations.length,
      failed: count('failed'),
      timeouts: count('timeout'),
      notApplicable: count('n-a'),
      medianMs: percentile(durations, 50),
      p95Ms: percentile(durations, 95),
      enough: measured.length >= MIN_TRIALS && profiles.length === 1,
      counters: Object.fromEntries(COUNTERS.map((counter) => {
        const values = measured.map((trial) => trial[counter]);
        return [counter, { total: values.reduce((sum, value) => sum + value, 0), median: percentile(values, 50) }];
      })),
    };
  });
}

/** Old and new groups may be compared only with enough trials on one profile. */
export function comparable(oldGroup, newGroup) {
  return Boolean(oldGroup?.enough && newGroup?.enough && oldGroup.profiles[0] === newGroup.profiles[0]
    && oldGroup.scenario === newGroup.scenario && oldGroup.platform === newGroup.platform);
}

export function parseTrials(text) {
  return text.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(aggregateTrials(parseTrials(readFileSync(process.argv[2], 'utf8'))), null, 2));
}
