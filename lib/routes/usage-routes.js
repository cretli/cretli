import { readApiKeyCosts, warmApiKeyCosts } from '../usage/api-key-costs.js';
/**
 * Usage ledger HTTP API. The client may report raw tokens; it may not set usd.
 *
 * Since stage 8 the read endpoints accept an exact ISO 8601 `[from, to)` range
 * plus an IANA `tz` for grouping, and share one filter vocabulary (role,
 * harness, workspace, accounting scope, subject). `/api/usage/insights` is the
 * single filter-consistent payload used by the chart, table, tooltips and CSV.
 */

import { ensureClaudeTranscriptRetention, getClaudeTranscriptRetentionStatus } from '../claude/claude-retention.ts';
import {
  recordUsage,
  summarizeUsage,
  summarizeUsageTimeseries,
  USAGE_TIMESERIES_BUCKETS,
  USAGE_TIMESERIES_GROUPS,
  USAGE_TIMESERIES_METRICS,
} from '../usage/usage-ledger.ts';
import { readHarnessContextSamples } from '../usage/harness-context-telemetry.ts';
import { analyzeContextCacheSeries } from '../usage/context-cache-series.ts';
import { evaluateSamplesCacheRegression } from '../usage/cache-regression-samples.ts';
import { inferObservedCacheTtlMs } from '../usage/cache-countdown.ts';
import { getCodexPlanLimits } from '../codex/codex-plan-limits.ts';
import { accountReadings, refreshPlanAccount, planAccountOverview, planAccountRegistry } from '../usage/plan-accounts.js';
import { loadProfileRegistry } from '../integration-profiles/registry.js';
import { isLegacyProfileId } from '../integration-profiles/contract.js';
import { getKeepAliveScheduler, handleKeepAliveRequest } from '../usage/keep-alive-service.ts';
import { buildWorkflowBreakdown } from '../usage/workflow-breakdown.ts';
import { readHarnessPlanLimits } from '../usage/harness-health.ts';
import { listHarnessUsageLimits } from '../harness-usage-limits.js';
import {
  acknowledgeUnclassifiedSignature,
  listUnclassifiedSignatures,
} from '../usage/unclassified-errors.js';
import { readUsageEvents, readUsageLedgerState, warmUsageEvents } from '../persist/usage-persist.js';
import { loadDelegationsReadonly } from '../persist/delegations-persist.js';
import { MODEL_PICK_USAGE_WINDOW_MS } from '../model-pick-policy.js';
import { guardAsyncRoutes } from '../http-async-guard.js';
import { loadModelPickRecordsReadonly } from '../persist/model-pick-decisions-persist.js';
import {
  buildDelegationQualityCycles,
  summarizeDelegationCycleCostMetrics,
} from '../delegation-cycle-outcomes.js';
import { fromOpenAiRealtimeUsage } from '../usage/usage-normalize.js';
import {
  buildUsageCoverage,
  buildUsageInsights,
  buildUsageKpis,
  delegationRowMatchesFilters,
  filterUsageEvents,
  groupEventsByZoneDay,
  sumUsageCost,
  sumUsageTokenBuckets,
} from '../usage/usage-insights.ts';
import {
  describeUsageWindow,
  filterEventsByWindow,
  resolveUsageWindow,
} from '../usage/usage-window.ts';
import { applyUsageSettingsPatch, getUsageSettings, hasInvalidOffersFeedUrl } from '../usage/usage-settings.ts';
import { addLimitOffer, dispatchOfferReminders, listLimitOffers, setLimitOfferStatus } from '../usage/limit-offers.ts';
import { readPlanUnusedHistory } from '../usage/plan-unused.ts';
import { pruneUsageJournal, summarizeUsageDataDir } from '../usage/usage-retention.ts';
import { buildChatCacheViewAsync } from '../usage/cache-freshness-view.ts';
import { buildResumeAdvice } from '../usage/resume-advice.ts';
import { getChatRunStateForChat } from '../chat-run-service.js';
import { readClaudeLoginEmail } from '../claude/claude-login-email.js';
import { getClaudeAuthMode } from '../claude/claude-auth-mode.ts';
import { loadSettings, saveSettings } from '../persist/settings.js';
import { loadUsageAdvice, loadUsageCoverage, loadUsageExplain, loadUsageLimitBurn, loadUsageTop } from '../usage/usage-top-read.ts';

export const USAGE_MAX_RANGE_DAYS = 92;
export const USAGE_MODEL_RANK_METRICS = Object.freeze(['tokens', 'usd', 'events', 'runs']);
const DEFAULT_MODEL_LIMIT = 50;
const MAX_MODEL_LIMIT = 200;

/**
 * @param {string} iso
 * @returns {string}
 */
export function monthStartIso(iso) {
  const raw = String(iso || new Date().toISOString());
  const day = raw.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return new Date().toISOString().slice(0, 8) + '01';
  return `${day.slice(0, 7)}-01`;
}

/**
 * Legacy day-range parser kept for the harness health callers. New code should
 * use {@link resolveUsageWindow} so an exact instant range and an IANA zone are
 * possible; this wrapper keeps their `{ from, to, days }` contract.
 *
 * @param {{ from?: unknown, to?: unknown, range?: unknown, tz?: unknown }|undefined} query
 * @returns {{ from: string, to: string, days: number }|{ error: string }}
 */
export function parseUsageRange(query) {
  const window = resolveUsageWindow({ ...(query || {}), tz: 'UTC', maxDays: USAGE_MAX_RANGE_DAYS });
  if (!window.ok) return { error: window.error };
  if (window.inputKind === 'day') {
    return { from: window.legacyDayFrom, to: window.legacyDayTo, days: window.days };
  }
  return { from: window.labelFrom, to: window.labelTo, days: window.days };
}

/** How long GET /api/usage/plan-limits waits for a live Codex read. */
const PLAN_LIMITS_CODEX_WAIT_MS = 3000;

/**
 * @param {unknown} value
 * @param {string[]} allowed
 * @returns {string}
 */
function oneOf(value, allowed) {
  const raw = String(value || '').trim().toLowerCase();
  return allowed.includes(raw) ? raw : '';
}

/**
 * Shared filter vocabulary for every usage read endpoint.
 *
 * @param {Record<string, any>} [query]
 * @returns {Record<string, any>}
 */
export function parseUsageFilters(query = {}) {
  return {
    role: String(query.role || query.purpose || '').trim().toLowerCase(),
    harness: String(query.harness || '').trim().toLowerCase(),
    origin: oneOf(query.origin, ['auto', 'manual', 'unknown']),
    workspaceFile: String(query.workspaceFile || query.workspace || query.workspace_folder || '').trim(),
    scope: oneOf(query.scope, ['own', 'consolidated']) || 'own',
    chatId: String(query.chatId || query.chat || '').trim(),
    subject: oneOf(query.subject, ['chat', 'delegation', 'internal']),
  };
}

/**
 * @param {unknown} window
 * @returns {{ from: string, to: string }}
 */
function windowResponseFields(/** @type {Record<string, any>} */ window) {
  if (window.inputKind === 'day') {
    return { from: window.legacyDayFrom, to: window.legacyDayTo };
  }
  if (window.range === 'today' || window.range === 'month') {
    return { from: window.labelFrom, to: window.labelTo };
  }
  return { from: window.from, to: window.to };
}

/**
 * Reads the ledger for a window and applies the instant + filter vocabulary.
 *
 * @param {Record<string, any>} window
 * @param {Record<string, any>} filters
 * @param {{ dataDir?: string }} ctx
 * @returns {{ events: Record<string, any>[], runs: Record<string, any>[], ledger: Record<string, any> }}
 */
function readScopedUsage(window, filters, ctx) {
  const rawEvents = readUsageEvents({
    from: window.readFrom,
    to: window.readTo,
    dataDir: ctx.dataDir,
    // The reports below only read the events, so no copy per request.
    shared: true,
  });
  const events = filterUsageEvents(filterEventsByWindow(rawEvents, window), filters);
  /** @type {Record<string, any>} */
  let ledger = { runs: [] };
  try {
    ledger = readUsageLedgerState({ dataDir: ctx.dataDir });
  } catch {
    // Coverage degrades to an empty run cohort rather than hiding the tab.
    ledger = { runs: [] };
  }
  return { events, runs: Array.isArray(ledger.runs) ? ledger.runs : [], ledger };
}

/**
 * GET /api/usage/summary payload; shared with the builtin MCP `usage_summary`.
 *
 * @param {Record<string, any>} query
 * @param {{ dataDir?: string, now?: any }} ctx
 * @returns {Record<string, any>}
 */
export function buildUsageSummaryResponse(query = {}, ctx = {}) {
  const window = resolveUsageWindow({ ...query, now: ctx.now });
  if (!window.ok) return { ok: false, error: window.error };
  const filters = parseUsageFilters(query);
  const { events, runs } = readScopedUsage(window, filters, ctx);
  const summary = summarizeUsage(events);
  // Disjoint buckets, cost provenance, zone-local days and coverage are added
  // beside the legacy summary so old readers keep their exact fields.
  summary.buckets = sumUsageTokenBuckets(events);
  summary.cost = sumUsageCost(events);
  summary.byZoneDay = groupEventsByZoneDay(events, window.tz);
  summary.kpi = buildUsageKpis(summary.byZoneDay, { now: ctx.now, tz: window.tz });
  summary.coverage = buildUsageCoverage({ runs, events, window, filters });
  summary.window = describeUsageWindow(window);
  summary.filters = filters;
  return { ok: true, ...windowResponseFields(window), tz: window.tz, window: describeUsageWindow(window), summary };
}

/**
 * Stored lockouts in their client shape: a plain local read, no CLI or network.
 *
 * @param {{ dataDir?: string }} ctx
 * @returns {Array<Record<string, any>>}
 */
function readClientLockouts(ctx, profiles = null) {
  return listHarnessUsageLimits(ctx.dataDir, Date.now(), profiles).map(({ harness, model, resetAt, code, resetSource, rateLimitType, quotaPool }) => ({ harness, model, resetAt, code, resetSource, rateLimitType, quotaPool }));
}


/**
 * Parse the optional profile selector of a limits request. Both parts are
 * required together (a partial selector fails closed), the profile must exist
 * and its generation must be current. The harness is read from the registry
 * row of that profile, never from the id text or the default harness, and the
 * request never falls back to host credentials.
 *
 * @param {Record<string, any>} query
 * @returns {{ none: true } | { error: { status: number, code: string } } | { harness: string, profileId: string, generation: number, scope: Record<string, string> }}
 */
export function parseLimitsProfileSelector(query) {
  const id = query?.credentialProfileId;
  const generation = query?.credentialProfileGeneration;
  if (id === undefined && generation === undefined) return { none: true };
  if (id === undefined || generation === undefined) return { error: { status: 400, code: 'profile_selector_incomplete' } };
  const profileId = String(id).trim();
  if (!profileId) return { error: { status: 400, code: 'profile_selector_incomplete' } };
  let registry;
  try { registry = loadProfileRegistry(); } catch { return { error: { status: 409, code: 'profile_unavailable' } }; }
  let row = registry.profiles.find((profile) => profile?.id === profileId);
  // The legacy host profile is explicit, never implied: `legacy:<harness>` only.
  if (!row && isLegacyProfileId(profileId)) row = { id: profileId, harness: profileId.slice('legacy:'.length), identityGeneration: 1, billingAccountId: '' };
  if (!row) return { error: { status: 404, code: 'profile_unavailable' } };
  if (Number(generation) !== Math.max(1, Math.floor(Number(row.identityGeneration) || 1))) {
    return { error: { status: 409, code: 'profile_identity_generation_stale' } };
  }
  const harness = String(row.harness || '').trim().toLowerCase();
  return {
    harness,
    profileId,
    generation: Number(generation),
    scope: { credentialProfileId: profileId, accountId: String(row.billingAccountId || '').trim() },
  };
}

// Load providers lazily because the registry imports every harness runtime.
async function listPlanLimitRefreshers() {
  /** @type {Map<string, Function>} */
  const readers = new Map();
  readers.set('claude', async ({ dataDir, force }) => {
    const { getClaudePlanLimits } = await import('../claude/claude-plan-limits.ts');
    return getClaudePlanLimits({ dataDir, force, allowEphemeral: true });
  });
  try {
    const { listBuiltinHarnessProviders } = await import('../agent-harness/builtin-harness-providers.ts');
    for (const provider of listBuiltinHarnessProviders()) {
      const fn = provider.room?.refreshPlanLimits;
      if (typeof fn === 'function') readers.set(provider.id, fn);
    }
  } catch {
    /* Registry unavailable: keep the Claude reader. */
  }
  return readers;
}

// The dashboard already displays stored values. It can wait for a cold CLI,
// whereas the shared MCP response must stay bounded by the shorter deadline.
export async function buildPlanLimitsResponse(ctx = {}) {
  const waitMs = ctx.accountDashboard ? 9000 : PLAN_LIMITS_CODEX_WAIT_MS;
  const readers = ctx.planLimitRefreshers
    ? new Map(ctx.planLimitRefreshers.map((fn, i) => [String(i), fn]))
    : await listPlanLimitRefreshers();
  readers.set('codex', ctx.readCodexPlanLimits || getCodexPlanLimits);
  const selected = ctx.accountHarness ? [ctx.accountHarness] : [...readers.keys()];
  const results = new Map();
  await Promise.all(selected.map(async harness => {
    const read = readers.get(harness);
    if (!read) return;
    let timer;
    try {
      const result = await Promise.race([
        read({ dataDir: ctx.dataDir, force: ctx.force === true }),
        new Promise(resolve => {
          timer = setTimeout(() => resolve({ available: false, reason: 'pending' }), waitMs);
        }),
      ]);
      results.set(harness, result);
    } catch {
      results.set(harness, { available: false, reason: 'read-failed' });
    } finally { clearTimeout(timer); }
  }));
  const codex = results.get('codex');
  if (ctx.accountDashboard) {
    const statuses = {};
    for (const harness of selected) {
      const result = results.get(harness);
      statuses[harness] = result?.available && !result.stored && result.windows?.length ? 'ok'
        : result?.reason === 'login-required' ? 'login-required' : 'unavailable';
    }
    return { ok: true, codex, statuses, ...accountReadings(ctx.dataDir) };
  }
  return {
    ok: true, codex,
    planLimits: readHarnessPlanLimits('', { dataDir: ctx.dataDir }),
    lockouts: readClientLockouts(ctx),
  };
}

/** Let waiting requests run between two heavy steps of one report. */
function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

/** @param {number} ms */
function lastDaysRange(ms) {
  const now = Date.now();
  return { from: new Date(now - ms).toISOString(), to: new Date(now).toISOString() };
}

/**
 * Load the day files of a window before the synchronous report reads them.
 *
 * @param {Record<string, any>} window
 * @param {{ dataDir?: string }} ctx
 */
function warmWindow(window, ctx) {
  return warmUsageEvents({ from: window.readFrom, to: window.readTo, dataDir: ctx.dataDir });
}

/**
 * Count persisted pick proposals inside the window. `null` means the store
 * could not be read, never a guessed zero.
 *
 * @param {Record<string, any>} window
 * @param {Function} loadRecords
 * @returns {number|null}
 */
function countProposals(window, loadRecords) {
  try {
    const records = loadRecords();
    return Object.values(records || {}).filter((record) => {
      const ms = Date.parse(String(record?.createdAt || ''));
      if (!Number.isFinite(ms)) return true;
      return ms >= window.fromMs && ms < window.toMs;
    }).length;
  } catch {
    return null;
  }
}

/**
 * Delegation rows + the review-cycle signals for the choices panel.
 *
 * The rows carry the same cohort filter as {@link summarizeExecutedChoices}:
 * role, origin, workspace and the exact `[from, to)` window. Cycle signals
 * (technical success, acceptance, manual acceptance, review verdicts) are built
 * from that already-windowed cohort, so changing Today/24h/30d moves the
 * choices and their denominators together. `proposals` is counted inside the
 * same window; a proposal store that cannot be read stays `null`.
 * Loaders are injectable so the route stays testable without touching the
 * shared delegation store.
 *
 * @param {Record<string, any>} filters
 * @param {Record<string, any>} window
 * @param {Record<string, any>} [ctx]
 * @returns {Promise<Record<string, any>>}
 */
async function buildChoicesContext(filters, window, ctx = {}) {
  const loadRows = typeof ctx.loadDelegations === 'function' ? ctx.loadDelegations : loadDelegationsReadonly;
  const loadRecords = typeof ctx.loadModelPickRecords === 'function'
    ? ctx.loadModelPickRecords
    : () => loadModelPickRecordsReadonly();
  let rows = [];
  try {
    rows = loadRows();
  } catch {
    rows = [];
  }
  // One cohort for every aggregate: the same fields summarizeExecutedChoices
  // uses, plus the window, so cycles can never see rows the choices dropped.
  const rowFilters = {
    role: filters.role,
    origin: filters.origin,
    workspace: filters.workspaceFile,
    fromMs: window?.fromMs,
    toMs: window?.toMs,
  };
  const scopedRows = (Array.isArray(rows) ? rows : [])
    .filter((row) => delegationRowMatchesFilters(row, rowFilters));
  let cycleMetrics = {};
  const verdicts = { pass: 0, fail: 0, blocked: 0, undecided: 0 };
  let technicalSuccess = 0;
  let technicalDenominator = 0;
  try {
    const cycles = buildDelegationQualityCycles({ rows: scopedRows, includeOpen: true });
    await warmUsageEvents(lastDaysRange(MODEL_PICK_USAGE_WINDOW_MS));
    cycleMetrics = summarizeDelegationCycleCostMetrics(cycles, { now: Date.now() });
    for (const cycle of cycles) {
      technicalDenominator += 1;
      if (cycle.technicalSuccess === true) technicalSuccess += 1;
      const list = Array.isArray(cycle.reviewVerdicts) ? cycle.reviewVerdicts : [];
      if (list.length === 0) {
        verdicts.undecided += 1;
        continue;
      }
      for (const verdict of list) {
        const key = String(verdict || '').toLowerCase();
        if (key === 'pass') verdicts.pass += 1;
        else if (key === 'fail') verdicts.fail += 1;
        else if (key === 'blocked') verdicts.blocked += 1;
        else verdicts.undecided += 1;
      }
    }
  } catch {
    cycleMetrics = {};
  }
  await yieldToEventLoop();
  return {
    rows: scopedRows,
    proposals: countProposals(window, loadRecords),
    cycleMetrics,
    verdicts,
    technicalSuccess,
    technicalDenominator,
  };
}

/**
 * @param {import('express').Express} app
 * @param {{ dataDir?: string, readCodexPlanLimits?: typeof getCodexPlanLimits, [key: string]: any }} [ctx]
 */
export function registerUsageRoutes(app, ctx = {}) {
  guardAsyncRoutes(app);
  app.get('/api/usage/api-key-costs', async (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.sendStatus(403);
    await warmApiKeyCosts({ dataDir: ctx.dataDir });
    res.json(readApiKeyCosts({ dataDir: ctx.dataDir }));
  });
  // Unclassified provider errors: redacted signature list + "reviewed" (ACK). Session
  // access is enforced by the global requireAuth; widget/MCP callers are refused here.
  app.get('/api/usage/unclassified-errors', async (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    try {
      const items = await listUnclassifiedSignatures({
        dataDir: ctx.dataDir,
        harness: req.query?.harness,
        includeAcked: req.query?.includeAcked === '1',
      });
      return res.json({ ok: true, items });
    } catch {
      return res.status(500).json({ ok: false, error: 'Could not read unclassified errors' });
    }
  });

  app.post('/api/usage/unclassified-errors/ack', (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const result = acknowledgeUnclassifiedSignature({ dataDir: ctx.dataDir, id: body.id, version: body.version });
    if (result.ok) return res.json({ ok: true, version: result.version });
    const status = result.reason === 'invalid_id' || result.reason === 'future_version' || result.reason === 'invalid_version' ? 400 : result.reason === 'unknown_episode' ? 404 : 409;
    return res.status(status).json({ ok: false, error: result.reason });
  });

  app.get('/api/usage/context-samples', (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    const range = parseUsageRange(req.query);
    if ('error' in range) return res.status(400).json({ ok: false, error: range.error });
    return res.json({ ok: true, samples: readHarnessContextSamples({
      dataDir: ctx.dataDir, from: range.from, to: range.to,
      harness: req.query?.harness, chatId: req.query?.chatId,
      workspaceFile: req.query?.workspaceFile, workspaceFolder: req.query?.workspaceFolder,
      model: req.query?.model, runId: req.query?.runId, delegationId: req.query?.delegationId, role: req.query?.role,
    }) });
  });
  // Shared for every harness: one chat's context/cache time series plus detected cache breaks.
  app.get('/api/usage/context-cache-series', (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    const chatId = String(req.query?.chatId || '').trim();
    if (!chatId) return res.status(400).json({ ok: false, error: 'chatId is required' });
    const samples = readHarnessContextSamples({ dataDir: ctx.dataDir, chatId });
    // `regression` is the consumer of detectCacheRegression: a warm turn that lost its cache.
    return res.json({
      ok: true,
      ...analyzeContextCacheSeries(samples),
      regression: evaluateSamplesCacheRegression(samples, { ttlMs: inferObservedCacheTtlMs(samples) }),
    });
  });
  app.get('/api/usage/plan-limits', async (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    const selector = parseLimitsProfileSelector(req.query);
    if ('error' in selector) return res.status(selector.error.status).json({ ok: false, error: selector.error.code });
    if (req.query?.scope === 'accounts') {
      try {
        const registry = planAccountRegistry();
        if ('none' in selector) {
          const overview = planAccountOverview(ctx.dataDir, registry);
          const email = await (ctx.readClaudeLoginEmail || readClaudeLoginEmail)();
          if (email) overview.localLabels.claude = email;
          return res.json(overview);
        }
        const profile = registry.profiles.find(row => row.id === selector.profileId && row.status === 'active'
          && row.identityGeneration === selector.generation && ['claude', 'codex'].includes(row.harness) && !isLegacyProfileId(row.id));
        if (!profile) return res.status(404).json({ ok: false, error: 'profile_unavailable' });
        const result = await refreshPlanAccount(ctx.dataDir, profile, req.query.force === '1');
        return res.json({ ok: true, ...result, ...accountReadings(ctx.dataDir, profile) });
      } catch {
        return res.status(409).json({ ok: false, error: 'profile_unavailable' });
      }
    }
    if (req.query?.scope === 'local' && 'none' in selector) {
      const accountHarness = String(req.query.harness || '');
      if (accountHarness && !['claude', 'codex', 'antigravity'].includes(accountHarness)) {
        return res.status(400).json({ ok: false, error: 'unsupported_harness' });
      }
      const [result, email] = await Promise.all([
        buildPlanLimitsResponse({ ...ctx, accountDashboard: true, accountHarness, force: req.query.force === '1' }),
        accountHarness === 'claude' ? (ctx.readClaudeLoginEmail || readClaudeLoginEmail)() : undefined,
      ]);
      return res.json({ ...result, claudeLoginEmail: email });
    }
    // A profiled request never reads host-wide state: lockouts are limited to the
    // selected profile (plus a wallet it provably shares) and the live read below
    // is chosen from the profile's own harness.
    if (!('none' in selector)) {
      const lockouts = readClientLockouts(ctx, { [selector.harness]: selector.scope }).filter((row) => row.harness === selector.harness);
      if (req.query?.scope === 'lockouts') return res.json({ ok: true, profileId: selector.profileId, lockouts });
      try {
        if (selector.harness === 'claude') {
          const { getClaudePlanLimits } = await import('../claude/claude-plan-limits.ts');
          const limits = await getClaudePlanLimits({
            dataDir: ctx.dataDir,
            allowEphemeral: false,
            credentialProfile: { credentialProfileId: selector.profileId, credentialProfileGeneration: selector.generation },
          });
          return res.json({ ok: true, profileId: selector.profileId, harness: 'claude', planLimits: limits, lockouts });
        }
        if (selector.harness === 'codex') {
          const read = ctx.readCodexPlanLimits || getCodexPlanLimits;
          const limits = await read({
            dataDir: ctx.dataDir,
            credentialProfile: { credentialProfileId: selector.profileId, credentialProfileGeneration: selector.generation },
          });
          return res.json({ ok: true, profileId: selector.profileId, harness: 'codex', codex: limits, lockouts });
        }
        // No profile-aware reader for this harness: say so, never answer with host data.
        return res.json({ ok: true, profileId: selector.profileId, harness: selector.harness, planLimits: null, available: false, reason: 'profile-limits-unavailable', lockouts });
      } catch (error) {
        const code = String(error?.code || 'profile_unavailable');
        return res.status(code === 'profile_unavailable' ? 404 : 409).json({ ok: false, error: code });
      }
    }
    // The new-chat modal reads only lockouts and must not wait for a live Codex read.
    if (req.query?.scope === 'lockouts') return res.json({ ok: true, lockouts: readClientLockouts(ctx) });
    return res.json(await buildPlanLimitsResponse(ctx));
  });

  // Local read of the in-memory cache state: never issues a model request.
  app.get('/api/usage/cache-freshness', async (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    const chatId = String(req.query?.chat_id || '').trim();
    if (!chatId) return res.status(400).json({ ok: false, error: 'chat_id is required' });
    const view = await buildChatCacheViewAsync(chatId, { dataDir: ctx.dataDir });
    return res.json({ ok: true, freshness: view.freshness, countdown: view.countdown });
  });

  // Advisory only: decides from local state whether to offer a cheaper resume.
  app.get('/api/usage/resume-advice', async (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    const chatId = String(req.query?.chat_id || '').trim();
    if (!chatId) return res.status(400).json({ ok: false, error: 'chat_id is required' });
    const view = await buildChatCacheViewAsync(chatId, { dataDir: ctx.dataDir });
    const readSettings = typeof ctx.loadSettings === 'function' ? ctx.loadSettings : loadSettings;
    const runState = view.chat ? (ctx.getChatRunState || getChatRunStateForChat)(view.chat) : null;
    const advice = buildResumeAdvice({
      harness: view.harness,
      model: view.chat?.model || '',
      billingMode: view.harness === 'claude' ? getClaudeAuthMode() : '',
      freshness: view.freshness,
      countdown: view.countdown,
      samples: view.samples,
      settings: getUsageSettings(readSettings()).resumeAdvice,
      runActive: runState ? !!(runState.busy || runState.waitingForInput) : false,
    });
    return res.json({ ok: true, advice });
  });

  // Operator overview of keep-alive plans and the benchmark gate (local read).
  app.get('/api/usage/keep-alive', (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    return res.json(getKeepAliveScheduler().overview());
  });

  // Optional paid cache keep-alive. `status` is a local read; `configure`,
  // `ping` and `stop` act only on a plan owned by `controllerChatId`.
  app.post('/api/usage/keep-alive', async (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const result = await handleKeepAliveRequest({
      action: body.action,
      controllerChatId: body.controllerChatId,
      delegationId: body.delegationId,
      mode: body.mode,
      limits: body.limits,
      idempotencyKey: body.idempotencyKey,
      reason: body.reason,
    });
    return res.json(result);
  });

  // Usage per delegation leaf and round, with the cost origin kept split.
  app.get('/api/usage/workflow-breakdown', async (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    const window = resolveUsageWindow({ ...req.query, now: ctx.now });
    if (!window.ok) return res.status(400).json({ ok: false, error: window.error });
    const filters = parseUsageFilters(req.query);
    await warmWindow(window, ctx);
    const { events } = readScopedUsage(window, filters, ctx);
    const loadRows = typeof ctx.loadDelegations === 'function' ? ctx.loadDelegations : loadDelegationsReadonly;
    let delegations = [];
    try {
      delegations = loadRows();
    } catch {
      delegations = [];
    }
    return res.json({
      ok: true,
      window: describeUsageWindow(window),
      breakdown: buildWorkflowBreakdown({
        events,
        delegations,
        keepAlivePings: getKeepAliveScheduler().listPings(),
      }),
    });
  });

  // Top consumers: ranked by fresh tokens (cache reads excluded) along one axis.
  app.get('/api/usage/top', async (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    const result = await loadUsageTop({ ...req.query, ...parseUsageFilters(req.query) }, { dataDir: ctx.dataDir, now: ctx.now });
    return res.status(result.ok ? 200 : 400).json(result);
  });

  // Which chats burned the harness's tokens in the look-back before each limit hit.
  app.get('/api/usage/limit-burn', async (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    const result = await loadUsageLimitBurn({ ...req.query, ...parseUsageFilters(req.query) }, { dataDir: ctx.dataDir, now: ctx.now });
    return res.status(result.ok ? 200 : 400).json(result);
  });

  app.get('/api/usage/advice', async (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    const result = await loadUsageAdvice({ ...req.query, ...parseUsageFilters(req.query) }, { dataDir: ctx.dataDir, now: ctx.now });
    return res.status(result.ok ? 200 : 400).json(result);
  });

  app.get('/api/usage/coverage', async (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    const result = await loadUsageCoverage({ ...req.query, ...parseUsageFilters(req.query) }, { dataDir: ctx.dataDir, now: ctx.now });
    return res.status(result.ok ? 200 : 400).json(result);
  });

  app.get('/api/usage/explain', async (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    const result = await loadUsageExplain({ ...req.query, ...parseUsageFilters(req.query) }, { dataDir: ctx.dataDir, now: ctx.now });
    return res.status(result.ok ? 200 : 400).json(result);
  });

  app.get('/api/usage/settings', (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    const readSettings = typeof ctx.loadSettings === 'function' ? ctx.loadSettings : loadSettings;
    return res.json({
      ok: true,
      settings: getUsageSettings(readSettings()),
      claudeTranscriptRetention: getClaudeTranscriptRetentionStatus({ dataDir: ctx.dataDir }),
      storage: summarizeUsageDataDir({ dataDir: ctx.dataDir }),
    });
  });

  // The usage Settings panel writes its own slice of config.json. Writing here,
  // next to the read endpoints, keeps retention/alerts independent from the
  // generic /api/settings shape while still reusing the same persisted file.
  app.post('/api/usage/settings', async (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    const readSettings = typeof ctx.loadSettings === 'function' ? ctx.loadSettings : loadSettings;
    const writeSettings = typeof ctx.saveSettings === 'function' ? ctx.saveSettings : saveSettings;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const patch = body.usage && typeof body.usage === 'object' ? body.usage : body;
    if (hasInvalidOffersFeedUrl(patch)) return res.status(400).json({ ok: false, error: 'offers_feed_url_invalid' });
    const settings = readSettings();
    const next = applyUsageSettingsPatch(settings.usage, patch);
    settings.usage = next;
    writeSettings(settings);
    await ensureClaudeTranscriptRetention(next.claudeTranscriptRetentionDays, { dataDir: ctx.dataDir });
    let pruned = null;
    if (body.pruneNow === true) {
      try {
        pruned = pruneUsageJournal({ dataDir: ctx.dataDir, retentionDays: next.retentionDays });
      } catch (error) {
        pruned = { error: error instanceof Error ? error.message : String(error) };
      }
    }
    return res.json({
      ok: true,
      settings: next,
      claudeTranscriptRetention: getClaudeTranscriptRetentionStatus({ dataDir: ctx.dataDir }),
      storage: summarizeUsageDataDir({ dataDir: ctx.dataDir }),
      ...(pruned ? { pruned } : {}),
    });
  });

  // Offers with a deadline and the finished weeks of unused quota (Usage → Limits).
  app.get('/api/usage/limit-offers', (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    try {
      return res.json({ ok: true, ...listLimitOffers({ dataDir: ctx.dataDir }), unusedWeeks: readPlanUnusedHistory({ dataDir: ctx.dataDir }) });
    } catch {
      return res.status(500).json({ ok: false, error: 'offers_unavailable' });
    }
  });

  app.post('/api/usage/limit-offers', (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    try {
      const offer = req.body && typeof req.body === 'object' ? req.body : {};
      const result = addLimitOffer({ dataDir: ctx.dataDir, source: 'manual', offer });
      if (result.ok === false) return res.status(400).json(result);
      if (result.created) void (ctx.dispatchOfferReminders || dispatchOfferReminders)({ dataDir: ctx.dataDir }).catch(() => { /* the next tick retries */ });
      return res.json(result);
    } catch {
      return res.status(500).json({ ok: false, error: 'offers_unavailable' });
    }
  });

  // Marking an offer as used or skipped silences its reminders: only a person does it.
  app.post('/api/usage/limit-offers/status', (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    try {
      const result = setLimitOfferStatus({ dataDir: ctx.dataDir, id: req.body?.id, status: req.body?.status });
      if (result.ok === false) return res.status(result.error === 'offer_not_found' ? 404 : 400).json(result);
      return res.json(result);
    } catch {
      return res.status(500).json({ ok: false, error: 'offers_unavailable' });
    }
  });

  app.get('/api/usage/summary', async (req, res) => {
    const window = resolveUsageWindow({ ...req.query, now: ctx.now });
    if (window.ok) await warmWindow(window, ctx);
    const result = buildUsageSummaryResponse(req.query, ctx);
    if (!result.ok) return res.status(400).json(result);
    return res.json(result);
  });

  app.get('/api/usage/timeseries', async (req, res) => {
    const window = resolveUsageWindow({ ...req.query, now: ctx.now });
    if (!window.ok) return res.status(400).json({ ok: false, error: window.error });
    const bucket = String(req.query?.bucket || 'day').trim() || 'day';
    if (!USAGE_TIMESERIES_BUCKETS.includes(bucket)) {
      return res.status(400).json({ ok: false, error: `Invalid bucket (${USAGE_TIMESERIES_BUCKETS.join('|')})` });
    }
    const groupBy = String(req.query?.groupBy || 'model').trim() || 'model';
    if (!USAGE_TIMESERIES_GROUPS.includes(groupBy)) {
      return res.status(400).json({ ok: false, error: `Invalid groupBy (${USAGE_TIMESERIES_GROUPS.join('|')})` });
    }
    const metric = String(req.query?.metric || 'usd').trim() || 'usd';
    if (!USAGE_TIMESERIES_METRICS.includes(metric)) {
      return res.status(400).json({ ok: false, error: `Invalid metric (${USAGE_TIMESERIES_METRICS.join('|')})` });
    }
    const filters = parseUsageFilters(req.query);
    await warmWindow(window, ctx);
    const { events } = readScopedUsage(window, filters, ctx);
    const timeseries = summarizeUsageTimeseries(events, {
      bucket,
      groupBy,
      metric,
      scope: filters.scope,
      tz: window.tz,
      fromMs: window.fromMs,
      toMs: window.toMs,
      from: window.inputKind === 'day' ? window.legacyDayFrom : window.labelFrom,
      to: window.inputKind === 'day' ? window.legacyDayTo : window.labelTo,
    });
    return res.json({
      ok: true,
      ...windowResponseFields(window),
      tz: window.tz,
      window: describeUsageWindow(window),
      filters,
      ...timeseries,
    });
  });

  app.get('/api/usage/models', async (req, res) => {
    const window = resolveUsageWindow({ ...req.query, now: ctx.now });
    if (!window.ok) return res.status(400).json({ ok: false, error: window.error });
    const metric = String(req.query?.metric || 'tokens').trim() || 'tokens';
    if (!USAGE_MODEL_RANK_METRICS.includes(metric)) {
      return res.status(400).json({ ok: false, error: `Invalid metric (${USAGE_MODEL_RANK_METRICS.join('|')})` });
    }
    const requestedLimit = Number.parseInt(String(req.query?.limit ?? ''), 10);
    const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.min(requestedLimit, MAX_MODEL_LIMIT)
      : DEFAULT_MODEL_LIMIT;
    const filters = parseUsageFilters(req.query);
    await warmWindow(window, ctx);
    const { events } = readScopedUsage(window, filters, ctx);
    const summary = summarizeUsage(events);
    const models = Object.entries(summary.byModel)
      .map(([model, row]) => {
        const harnesses = Array.isArray(row.harnesses) ? row.harnesses : [];
        return {
          model,
          harness: row.harness ?? harnesses[0] ?? null,
          harnesses,
          usd: row.usd,
          estimatedUsd: row.estimatedUsd,
          unpricedEvents: row.unpricedEvents,
          events: row.events,
          runs: row.runs,
          okRuns: row.okRuns,
          errorRuns: row.errorRuns,
          limitHits: row.limitHits,
          p50LatencyMs: row.p50LatencyMs ?? null,
          p95LatencyMs: row.p95LatencyMs ?? null,
          tokens: row.tokens,
          totalTokens: sumGroupTokens(row),
        };
      })
      .filter((row) => row.events > 0 || row.runs > 0)
      .sort((a, b) => {
        const primary = rankValue(b, metric) - rankValue(a, metric);
        if (primary !== 0) return primary;
        return b.totalTokens - a.totalTokens || a.model.localeCompare(b.model);
      })
      .slice(0, limit);
    return res.json({
      ok: true,
      ...windowResponseFields(window),
      tz: window.tz,
      window: describeUsageWindow(window),
      filters,
      metric,
      models,
    });
  });

  app.get('/api/usage/insights', async (req, res) => {
    const window = resolveUsageWindow({ ...req.query, now: ctx.now });
    if (!window.ok) return res.status(400).json({ ok: false, error: window.error });
    const filters = parseUsageFilters(req.query);
    await warmWindow(window, ctx);
    const { events, runs } = readScopedUsage(window, filters, ctx);
    await yieldToEventLoop();
    const choices = await buildChoicesContext(filters, window, ctx);
    const insights = buildUsageInsights({
      events,
      runs,
      window,
      filters: { ...filters, fromMs: window.fromMs, toMs: window.toMs },
      choicesRows: choices.rows,
      proposals: choices.proposals,
      cycleMetrics: choices.cycleMetrics,
      verdicts: choices.verdicts,
    });
    // The cycle-derived technical success denominator is exposed explicitly
    // rather than inferred from the delegation-row outcome.
    insights.signals.technicalSuccess = {
      n: choices.technicalSuccess,
      denominator: choices.technicalDenominator,
      ratio: choices.technicalDenominator > 0
        ? Number((choices.technicalSuccess / choices.technicalDenominator).toFixed(6))
        : null,
    };
    return res.json({
      ok: true,
      ...windowResponseFields(window),
      tz: window.tz,
      window: describeUsageWindow(window),
      insights,
    });
  });

  app.post('/api/usage/events', (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (body.usd != null) {
      return res.status(400).json({ ok: false, error: 'Client must not send usd' });
    }
    const provider = String(body.provider || '').trim();
    if (!provider) {
      return res.status(400).json({ ok: false, error: 'Missing provider' });
    }
    const tokens = body.usage
      ? fromOpenAiRealtimeUsage(body.usage)
      : body.tokens && typeof body.tokens === 'object'
        ? body.tokens
        : null;
    if (!tokens) {
      return res.status(400).json({ ok: false, error: 'Missing usage' });
    }
    const event = recordUsage(
      {
        provider,
        feature: body.feature || 'voice-live',
        model: body.model,
        tokens,
        source: 'client',
        chatId: body.chatId,
        workspaceFile: body.workspaceFile,
      },
      ctx
    );
    return res.json({
      ok: true,
      event: { id: event.id, usd: event.usd, tokens: event.tokens },
    });
  });
}

/**
 * @param {Record<string, any>} row
 * @returns {number}
 */
function sumGroupTokens(row) {
  let total = 0;
  for (const value of Object.values(row?.tokens || {})) {
    const count = Number(value);
    if (Number.isFinite(count) && count > 0) total += count;
  }
  return total;
}

/**
 * @param {Record<string, any>} row
 * @param {string} metric
 * @returns {number}
 */
function rankValue(row, metric) {
  if (metric === 'usd') return Number.isFinite(row?.usd) ? row.usd : 0;
  if (metric === 'events') return Number(row?.events) || 0;
  if (metric === 'runs') return Number(row?.runs) || 0;
  return sumGroupTokens(row);
}
