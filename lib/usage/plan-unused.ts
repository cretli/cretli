/**
 * Weekly plan quota that is about to reset unused.
 *
 * Pure projection of the unused share, a small state file with the open weekly
 * windows and the last eight finished weeks per account, and a bounded refresh
 * of accounts that are not running anything (their readings go stale exactly
 * when quota is being wasted). Nothing here starts work on its own.
 */

import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../persist/atomic-write.js';
import { resolveDataPath } from '../runtime-paths.js';
import { isLegacyProfileId } from '../integration-profiles/contract.js';
import { accountReadings, planAccountRegistry, refreshPlanAccount } from './plan-accounts.js';
import { PLAN_WINDOW_STALE_MS } from './plan-window-forecast.ts';

const HOUR_MS = 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * HOUR_MS;

/** Hours before the reset at which an alert is due (tightest last). */
export const PLAN_UNUSED_STAGES_HOURS = Object.freeze([48, 12]);
/** Finished weeks kept per account window. */
export const PLAN_UNUSED_HISTORY_WEEKS = 8;
/** At most one refresh attempt per account in this period. */
export const PLAN_UNUSED_REFRESH_INTERVAL_MS = HOUR_MS;
/** Providers move a reset by a second or so between readings of one window. */
const SAME_WINDOW_TOLERANCE_MS = 12 * HOUR_MS;
/** A hung provider CLI must not hold the alert loop. */
const REFRESH_TIMEOUT_MS = 30_000;
/** Harnesses whose host login can be read without a running chat. */
const LOCAL_REFRESH_HARNESSES = new Set(['claude', 'codex', 'antigravity']);
/** Windows that describe a whole account or one of its shared model pools. */
const ACCOUNT_WINDOW_POOLS = new Set(['', 'codex', 'gemini', 'claude_gpt']);

export interface PlanUnusedProjection {
  utilization: number;
  unusedPercent: number;
  percentPerHour: number;
  resetMs: number;
  observedMs: number;
}

export interface PlanUnusedWindow {
  accountKey: string;
  harness: string;
  /** Name from Settings; empty for the host login without a label. */
  accountLabel: string;
  isLocal: boolean;
  rateLimitType: string;
  /** First seen reset of this window: stable while the provider jitters it. */
  windowId: string;
  resetsAt: string;
  observedAt: string;
  utilization: number;
  unusedPercent: number;
}

type OpenWindow = Omit<PlanUnusedWindow, 'unusedPercent'>;
interface PlanUnusedState {
  version: number;
  open: Record<string, OpenWindow>;
  weeks: PlanUnusedWindow[];
  attempts: Record<string, string>;
}

interface PlanAccount {
  key: string;
  harness: string;
  label: string;
  isLocal: boolean;
  /** Registry row of a managed account; null for the host login. */
  profile: Record<string, any> | null;
  rows: Record<string, any>[];
}

/**
 * Weekly window of a whole account. Per-model weekly caps are skipped: they lie
 * inside the account window and would only repeat the same alert.
 */
export function isAccountWeeklyWindow(rateLimitType: unknown): boolean {
  const raw = String(rateLimitType || '').trim().toLowerCase();
  const colon = raw.lastIndexOf(':');
  return raw.slice(colon + 1) === 'seven_day' && ACCOUNT_WINDOW_POOLS.has(colon >= 0 ? raw.slice(0, colon) : '');
}

/**
 * Unused share at the reset: 100 - (used + rate * time left). The rate is the
 * measured forecast, or the average since the window opened when there is none.
 * Time left counts from the reading, so an old reading is extrapolated too.
 */
export function projectPlanUnused(row: Record<string, any> | null | undefined, now: number): PlanUnusedProjection | null {
  if (!row || row.scopeMismatch === true || row.utilization == null || row.utilization === '') return null;
  const utilization = Number(row.utilization);
  const resetMs = Date.parse(String(row.resetsAt || ''));
  const observedMs = Date.parse(String(row.utilizationObservedAt || row.observedAt || ''));
  if (!Number.isFinite(utilization) || !Number.isFinite(resetMs) || !Number.isFinite(observedMs) || resetMs <= now) return null;
  const measured = Number(row.forecast?.percentPerHour);
  const elapsedHours = Math.max(1, (observedMs - (resetMs - WEEK_MS)) / HOUR_MS);
  const percentPerHour = measured > 0 ? measured : Math.max(0, utilization) / elapsedHours;
  const used = utilization + percentPerHour * Math.max(0, resetMs - observedMs) / HOUR_MS;
  return { utilization, percentPerHour, resetMs, observedMs, unusedPercent: Math.min(100, Math.max(0, 100 - used)) };
}

/** Tightest alert stage reached, or null while the reset is further away. */
export function planUnusedStage(resetMs: number, now: number): number | null {
  const hoursLeft = (resetMs - now) / HOUR_MS;
  if (!(hoursLeft > 0)) return null;
  return [...PLAN_UNUSED_STAGES_HOURS].sort((a, b) => a - b).find((hours) => hoursLeft <= hours) ?? null;
}

function statePath(dataDir?: unknown): string {
  return path.join(String(dataDir || '').trim() || resolveDataPath(), 'usage', 'plan-unused.json');
}

function readState(dataDir?: unknown): PlanUnusedState {
  let parsed: any = null;
  try { parsed = JSON.parse(fs.readFileSync(statePath(dataDir), 'utf8')); } catch { /* first run or damaged file */ }
  const record = (value: any) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
  return {
    version: 1,
    open: record(parsed?.open),
    weeks: Array.isArray(parsed?.weeks) ? parsed.weeks.filter((row: any) => row && typeof row === 'object') : [],
    attempts: record(parsed?.attempts),
  };
}

function writeState(dataDir: unknown, state: PlanUnusedState): void {
  try {
    fs.mkdirSync(path.dirname(statePath(dataDir)), { recursive: true });
    writeJsonAtomic(statePath(dataDir), state);
  } catch (error) {
    console.warn('[plan-unused] state write failed:', (error as Error)?.message || error);
  }
}

/** Every login with its own readings: host logins first, then managed accounts. */
function listPlanAccounts(dataDir: unknown, now: number): PlanAccount[] {
  const dir = dataDir ? String(dataDir) : undefined;
  const registry = planAccountRegistry();
  const accounts: PlanAccount[] = [];
  const localRows = new Map<string, Record<string, any>[]>();
  for (const row of accountReadings(dir, null, now).planLimits as Record<string, any>[]) {
    if (!isAccountWeeklyWindow(row.rateLimitType)) continue;
    const harness = String(row.harness || '').toLowerCase();
    localRows.set(harness, [...(localRows.get(harness) || []), row]);
  }
  for (const [harness, rows] of localRows) {
    const legacy = registry.profiles.find((profile: any) => profile.harness === harness && isLegacyProfileId(profile.id));
    const label = legacy?.label && legacy.label !== 'Legacy' ? legacy.label : '';
    accounts.push({ key: `${harness}:local`, harness, label, isLocal: true, profile: null, rows });
  }
  for (const profile of registry.profiles as Record<string, any>[]) {
    if (profile.status !== 'active' || isLegacyProfileId(profile.id)) continue;
    const rows = (accountReadings(dir, profile, now).planLimits as Record<string, any>[])
      .filter((row) => isAccountWeeklyWindow(row.rateLimitType));
    accounts.push({
      // A new sign-in of the same profile is another quota.
      key: `${profile.harness}:${profile.id}@${Number(profile.identityGeneration) || 1}`,
      harness: profile.harness, label: profile.label || profile.id, isLocal: false, profile, rows,
    });
  }
  return accounts;
}

const sameWindow = (left: unknown, right: unknown) =>
  Math.abs(Date.parse(String(left)) - Date.parse(String(right))) < SAME_WINDOW_TOLERANCE_MS;

/**
 * Update the open windows from the stored readings, move finished ones to the
 * history and return the live windows with their projection.
 */
export function trackPlanUnusedWindows(input: { dataDir?: unknown; now?: number } = {}): PlanUnusedWindow[] {
  const now = input.now ?? Date.now();
  const state = readState(input.dataDir);
  const before = JSON.stringify(state);
  const live: PlanUnusedWindow[] = [];
  for (const account of listPlanAccounts(input.dataDir, now)) {
    for (const row of account.rows) {
      const resetsAt = String(row.resetsAt || '');
      if (row.scopeMismatch || row.utilization == null || !Number.isFinite(Date.parse(resetsAt))) continue;
      const key = `${account.key}:${row.rateLimitType}`;
      const recorded = state.weeks.some((week) => `${week.accountKey}:${week.rateLimitType}` === key && sameWindow(week.windowId, resetsAt));
      if (recorded) continue;
      const previous = state.open[key];
      // An unrecorded previous week must be closed before its slot is reused.
      if (previous && !sameWindow(previous.resetsAt, resetsAt)) closeWindow(state, key, now);
      const known = state.open[key];
      const window: OpenWindow = {
        accountKey: account.key, harness: account.harness, accountLabel: account.label, isLocal: account.isLocal,
        rateLimitType: String(row.rateLimitType), windowId: known?.windowId || resetsAt, resetsAt,
        observedAt: String(row.utilizationObservedAt || row.observedAt || ''), utilization: Number(row.utilization),
      };
      state.open[key] = window;
      const projection = projectPlanUnused(row, now);
      if (projection) live.push({ ...window, unusedPercent: projection.unusedPercent });
    }
  }
  for (const key of Object.keys(state.open)) {
    if (Date.parse(state.open[key].resetsAt) <= now) closeWindow(state, key, now);
  }
  state.weeks = state.weeks.filter((week) => Date.parse(week.resetsAt) > now - PLAN_UNUSED_HISTORY_WEEKS * WEEK_MS);
  if (JSON.stringify(state) !== before) writeState(input.dataDir, state);
  return live;
}

/** A week is recorded only when its last reading is at most this old at the reset. */
const HISTORY_READING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Drop an open window; it becomes history only when its reset really passed. */
function closeWindow(state: PlanUnusedState, key: string, now: number): void {
  const window = state.open[key];
  delete state.open[key];
  if (!window || Date.parse(window.resetsAt) > now) return;
  // An old reading says nothing about how the week ended.
  if (!(Date.parse(window.resetsAt) - Date.parse(window.observedAt) <= HISTORY_READING_MAX_AGE_MS)) return;
  state.weeks.push({ ...window, unusedPercent: Math.min(100, Math.max(0, 100 - window.utilization)) });
}

/** Finished weeks, newest first. */
export function readPlanUnusedHistory(input: { dataDir?: unknown; now?: number } = {}): PlanUnusedWindow[] {
  const cutoff = (input.now ?? Date.now()) - PLAN_UNUSED_HISTORY_WEEKS * WEEK_MS;
  return readState(input.dataDir).weeks
    .filter((week) => Date.parse(week.resetsAt) > cutoff)
    .sort((left, right) => right.resetsAt.localeCompare(left.resetsAt));
}

async function refreshAccount(account: PlanAccount, dataDir: unknown): Promise<void> {
  const dir = dataDir ? String(dataDir) : undefined;
  if (account.profile) {
    await refreshPlanAccount(dir, account.profile);
    return;
  }
  // The route module owns the per-harness host readers; loaded only when needed.
  const { buildPlanLimitsResponse } = await import('../routes/usage-routes.js');
  await buildPlanLimitsResponse({ dataDir: dir, accountDashboard: true, accountHarness: account.harness });
}

/**
 * Refresh accounts whose weekly reading is older than six hours, one at a time
 * and at most once an hour each. A failure keeps the old reading; the alert then
 * names its time.
 */
export async function refreshStalePlanAccounts(input: {
  dataDir?: unknown;
  now?: number;
  refresh?: (account: { key: string; harness: string; profile: Record<string, any> | null }) => Promise<unknown> | unknown;
} = {}): Promise<string[]> {
  const now = input.now ?? Date.now();
  const attempted: string[] = [];
  for (const account of listPlanAccounts(input.dataDir, now)) {
    const refreshable = account.profile
      ? ['claude', 'codex'].includes(account.harness) && !/api/i.test(String(account.profile.authMethod || ''))
      : LOCAL_REFRESH_HARNESSES.has(account.harness);
    if (!refreshable) continue;
    const newest = Math.max(0, ...account.rows
      .filter((row) => row.utilization != null)
      .map((row) => Date.parse(String(row.utilizationObservedAt || row.observedAt)) || 0));
    if (now - newest <= PLAN_WINDOW_STALE_MS) continue;
    const state = readState(input.dataDir);
    if (now - (Date.parse(state.attempts[account.key]) || 0) < PLAN_UNUSED_REFRESH_INTERVAL_MS) continue;
    // Recorded before the read, so a restart in the middle does not retry at once.
    state.attempts[account.key] = new Date(now).toISOString();
    for (const [key, at] of Object.entries(state.attempts)) {
      if (!(now - Date.parse(at) < WEEK_MS)) delete state.attempts[key];
    }
    writeState(input.dataDir, state);
    attempted.push(account.key);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        input.refresh ? input.refresh(account) : refreshAccount(account, input.dataDir),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), REFRESH_TIMEOUT_MS); }),
      ]);
    } catch (error) {
      console.warn('[plan-unused] refresh failed:', account.harness, (error as Error)?.message || error);
    } finally {
      clearTimeout(timer);
    }
  }
  return attempted;
}
