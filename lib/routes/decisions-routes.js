import { startDecisionTiming } from '../server-health/decision-timings.js';
import { observeJson, readTimer } from '../server-health/read-phases.js';
import { registerDecisionGateChangeListener } from '../decisions/gate-changes.js';
import { setSmartMergeServerContext } from '../decisions/integration-smart-merge.js';
import { syncGateDecisionCards } from '../decisions/gate-adapters.js';
import fs from 'node:fs';
import path from 'node:path';
import { isAuthenticated, isAgentSessionRequest, verifyCsrfToken } from '../auth.js';
import { resolveRequestTodoHome, registerTodoHomeGuard } from '../todo-home-http.js';
import { requestDecision, OTHER_ANSWER_ID, MULTI_ANSWER_ID, validMultiOptionIds } from '../decisions/decision-request.js';
import {
  antiReflexFromSummary, computeDecisionMetrics, computeDecisionStats, evaluatePolicyUpgrades, readAutonomyState, runAutoDecisions,
  undoAutoDecision, writeAutonomyState,
} from '../decisions/decision-autonomy.js';
import {
  changeDecision, getDecision, getDecisionHistorySummary, listDecisionEvents, listDecisionHistory, listDecisions, listPendingDecisions, listPendingDecisionViews,
  onDecisionStoresClose, startDecisionReceiptsRetention,
} from '../decisions/decision-store.js';
import { createDecisionEffectsRunner, defaultPostEffectHandlers, queuedPostEffects } from '../decisions/decision-effects.js';
import { createKeyedCoalescer } from '../decisions/keyed-coalescer.js';
import { applyDecisionContinuation, presentDecision } from '../decisions/decision-continuation.js';
import { DECISION_SYNC_SUMMARY, executeDecision, syncDecisionCards } from '../decisions/decision-adapters.js';
import { consumeDecisionToken, NEVER_TOKEN_KINDS } from '../decisions/decision-push.js';
import { withContextSummaries } from '../decisions/decision-context.js';
import { triageReviewHead } from '../decisions/triage-proposal.js';
import { getDecisionExplainService, getDecisionExplainSettings, saveDecisionExplainEnabled } from '../decisions/decision-explain.js';
import { resolveDecisionScreenshotFile } from '../decisions/decision-screenshots.js';
import { registerTodoChangeListener, withTodoChangeNotificationsSuppressed } from '../persist/todos-store.js';
import { samePath } from '../same-path.js';
import { projectPermissionPolicy, validProjectChoice } from '../decisions/project-permission-policy.js';
import { listEnabledWorkspaceHomes } from '../todo-home.js';
import { evaluateVoiceDecisionRequest } from '../voice/voice-decision-policy.js';
import { appendVoiceAuthorityAudit, readVoiceAuthorityPolicy } from '../voice/voice-authority-store.js';

export function isHumanDecisionRequest(req) {
  return !req.mcpIntegration && !req.widgetAccess && isAuthenticated(req)
    && verifyCsrfToken(req) && !isAgentSessionRequest(req);
}
/** Immutable snapshot of the answer, appended to the card's event log in the same transaction as `decided`. */
function answeredEvent(optionId, result, at) {
  return { key: 'answered', type: 'answered', at, snapshot: {
    optionId, text: String(result.response?.text || ''), continuation: result.continuation || null,
    ...(Array.isArray(result.response?.optionIds) ? { optionIds: result.response.optionIds } : {}),
  } };
}
export function audit(dataDir, row) {
  const file = path.join(dataDir, 'approvals', 'decisions-audit.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Record the selected task without copying unrelated task titles into the audit log.
  const subject = { ...row.subject };
  if (projectPermissionPolicy(row.kind)) {
    delete subject.choices;
    if (row.response?.selectedTodoId) subject.selectedTodoId = row.response.selectedTodoId;
  }
  fs.appendFileSync(file, JSON.stringify({
    at: row.decidedAt, id: row.id, kind: row.kind, subject,
    optionId: row.optionId, decidedBy: row.decidedBy,
    ...(row.decisionMeta?.source === 'voice' ? { source: 'voice' } : {}),
  }) + '\n', { mode: 0o600 });
}
/** A `deciding` claim older than this may be reopened by an explicit human action. */
export const DEFAULT_CLAIM_LEASE_MS = 5 * 60 * 1000;
/** How long a resolve waits for its continuation before answering with the saved (not yet applied) state. */
export const DEFAULT_INLINE_EFFECT_BUDGET_MS = 150;
/** Delay of the restart replay of unsettled post-response effects (`CRETLI_DECISION_EFFECTS_REPLAY=0` disables it). */
export const DEFAULT_EFFECTS_REPLAY_DELAY_MS = 10_000;

/** Marker `withinBudget` resolves with when the budget ran out before the promise settled. */
const BUDGET_EXCEEDED = Symbol('budget-exceeded');

/** Resolves with the promise's value, or `fallback` once `ms` passed. */
function withinBudget(promise, ms, fallback = null) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); timer.unref?.(); });
  return Promise.race([promise.catch(() => fallback), timeout]).finally(() => clearTimeout(timer));
}

export function registerDecisionsRoutes(app, ctx) {
  startDecisionReceiptsRetention(ctx.dataDir);
  setSmartMergeServerContext({ baseUrl: () => ctx.getLocalCallbackBaseUrl?.() || '', insecureTls: ctx.useHttps === true });
  const syncing = new Map();
  registerDecisionGateChangeListener(ctx.dataDir, (workspaceFolder, dataDir) => {
    if (dataDir && dataDir !== ctx.dataDir) return;
    if (syncing.has(workspaceFolder)) { syncing.set(workspaceFolder, true); return; }
    syncing.set(workspaceFolder, false);
    setImmediate(async () => {
      try {
        do {
          syncing.set(workspaceFolder, false);
          await syncGateDecisionCards(ctx.dataDir, workspaceFolder);
        } while (syncing.get(workspaceFolder));
      } catch (error) { console.error('[decisions] gate sync failed:', error); }
      finally { syncing.delete(workspaceFolder); }
    });
  });
  /**
   * One card sync per workspace at a time: a caller that arrives while a sync runs joins the single queued
   * follow-up sync (it starts after the running one, so it sees the caller's writes). GET polls, todo change
   * storms and the post-response effects of several resolves no longer stack full syncs on the storage worker.
   */
  // `ctx.syncDecisionCards` is a test seam (counts/gates syncs); production always uses the real sync.
  const syncCards = typeof ctx.syncDecisionCards === 'function' ? ctx.syncDecisionCards : syncDecisionCards;
  const syncCoalescer = createKeyedCoalescer(workspaceFolder => syncCards(ctx.dataDir, workspaceFolder));
  const coalescedSync = (workspaceFolder) => syncCoalescer.run(workspaceFolder);
  /**
   * Sync behind the card list. It never waits for Git: integration cards without a fresh check are shown as
   * stored and re-checked by a full sync in the background, which announces changed cards over WebSocket.
   */
  const listCoalescer = createKeyedCoalescer(async workspaceFolder => {
    const started = performance.now();
    const timing = {};
    const result = await syncCards(ctx.dataDir, workspaceFolder, timing, { deferGit: true });
    return { result, started, timing };
  });
  const integrationChecks = new Set();
  let integrationCheckTail = Promise.resolve();
  let storesClosing = false;
  /** One workspace at a time, so a list across all projects does not start Git checks in every one of them at once. */
  function checkIntegrationInBackground(workspaceFolder) {
    if (integrationChecks.has(workspaceFolder)) return;
    integrationChecks.add(workspaceFolder);
    integrationCheckTail = integrationCheckTail.then(async () => {
      if (!storesClosing) await syncCoalescer.run(workspaceFolder);
    }).catch((error) => {
      if (!storesClosing) console.error('[decisions] background integration check failed:', error?.message || error);
    }).finally(() => { integrationChecks.delete(workspaceFolder); });
  }
  async function listSync(workspaceFolder, phase) {
    const requested = performance.now();
    const { result, started, timing } = await listCoalescer.run(workspaceFolder);
    if (timing.deferredIntegration) checkIntegrationInBackground(workspaceFolder);
    phase('sync', { ...timing, queue: started - requested, run: performance.now() - started });
    return result;
  }
  // Durable post-response effects (lib/decisions/decision-effects.js): continuation and card sync after the answer.
  const effects = ctx.decisionEffects || createDecisionEffectsRunner({
    dataDir: ctx.dataDir,
    handlers: defaultPostEffectHandlers(ctx.dataDir, (_dataDir, workspaceFolder) => coalescedSync(workspaceFolder)),
  });
  const inlineBudgetMs = ctx.inlineEffectBudgetMs ?? DEFAULT_INLINE_EFFECT_BUDGET_MS;
  let replayStarted = false;
  const replayEffects = () => {
    if (replayStarted || process.env.CRETLI_DECISION_EFFECTS_REPLAY === '0') return;
    replayStarted = true;
    clearTimeout(replayTimer);
    void effects.replayPending().catch((error) => console.error('[decisions] post-response effects replay failed:', error?.message || error));
  };
  // After a restart: replay unsettled markers shortly after start, or on the first decisions request if sooner.
  const replayTimer = setTimeout(replayEffects, ctx.effectsReplayDelayMs ?? DEFAULT_EFFECTS_REPLAY_DELAY_MS);
  replayTimer.unref?.();
  onDecisionStoresClose(async () => {
    storesClosing = true;
    replayStarted = true;
    clearTimeout(replayTimer);
    effects.stop();
    await effects.idle();
  });
  registerTodoHomeGuard(app, '/api/decisions');
  registerTodoChangeListener((changedDataDir, changedCwd) => {
    if (changedDataDir === ctx.dataDir) return coalescedSync(changedCwd);
    return undefined;
  });
  /** Read model of a card; a continuation the effects runner is applying right now is not offered for retry. */
  const present = (card) => presentDecision(ctx.dataDir, card, { running: effects.isRunning?.(card.id) === true });
  /** List rows: `needs_human` cards get the full read model, other cards only their context summaries. */
  const listView = (card) => (card.kind === 'needs_human' ? present(card) : withContextSummaries(ctx.dataDir, card));
  const cwd = (req) => resolveRequestTodoHome(req, ctx.getCurrentCwd());
  // Agent-facing create/read endpoint. It never accepts an option or performs a resolution.
  app.post('/api/decisions/request', async (req, res) => {
    try {
      const chatId = req.mcpIntegration?.chatId || req.body?.chatId;
      const result = await requestDecision(ctx.dataDir, { ...req.body, chatId, workspaceFolder: cwd(req) });
      return res.json(result);
    } catch (error) {
      return res.status(error.code === 'OUT_OF_SCOPE' ? 403 : 400).json({ ok: false, error: error.message, code: error.code });
    }
  });
  // Service-worker action endpoint. The single-use push token is the credential (no session/CSRF);
  // it accepts only the Yes/No options of the card it was issued for.
  app.post('/api/decisions/resolve-by-token', async (req, res) => {
    const { token, choice, endpoint } = req.body || {};
    try {
      const used = /** @type {any} */ (consumeDecisionToken(token, { choice, endpoint }));
      if (!used.ok) return res.status(used.reason === 'invalid_choice' ? 400 : 403).json({ ok: false, error: used.reason });
      const card = await getDecision(ctx.dataDir, used.record.decisionId);
      if (card && NEVER_TOKEN_KINDS.includes(card.kind)) return res.status(403).json({ ok: false, error: 'not_allowed' });
      if (!card || card.status !== 'pending' || card.revision !== used.record.revision
        || !card.options.some((o) => o.id === used.optionId)) {
        return res.status(409).json({ ok: false, code: 'CONFLICT', error: 'Decision is stale' });
      }
      const claimed = await changeDecision(ctx.dataDir, card.id, card.revision, 'deciding', { claimedAt: new Date().toISOString() });
      if (!claimed) return res.status(409).json({ ok: false, code: 'CONFLICT', error: 'Decision is stale' });
      const claim = { revision: claimed.revision };
      const leave = (status, details, event) => changeDecision(ctx.dataDir, card.id, claim.revision, status, details, 'deciding', event);
      let result;
      try {
        result = await withTodoChangeNotificationsSuppressed(() => executeDecision(card, used.optionId, ctx.dataDir, '', req, claim));
      } catch (error) {
        await leave(error?.code === 'CONFLICT' ? 'stale' : 'pending', {}).catch(() => {});
        throw error;
      }
      if (!result.ok) {
        await leave(result.reason === 'stale' || result.reason === 'conflict' ? 'stale' : 'pending', result.cardDetails || {});
        return res.status(409).json({ ok: false, code: 'CONFLICT', error: result.reason });
      }
      const decidedAt = new Date().toISOString();
      const decided = await leave('decided', {
        optionId: used.optionId, response: result.response || { text: '' },
        decidedAt, decidedBy: { kind: 'push' }, ...(result.continuation ? { continuation: result.continuation } : {}),
        postEffects: queuedPostEffects(decidedAt),
      }, answeredEvent(used.optionId, result, decidedAt));
      if (!decided) return res.status(409).json({ ok: false, code: 'CONFLICT', error: 'Decision is stale' });
      audit(ctx.dataDir, decided);
      // Continuation and card sync run after the response from the durable marker written with `decided`.
      void effects.run(decided.id);
      return res.json({ ok: true, decisionId: decided.id, optionId: used.optionId });
    } catch (err) {
      return res.status(500).json({ ok: false, error: 'resolve_failed' });
    }
  });
  /** Pending cards of one workspace after the sync, auto-decide and policy-upgrade passes. */
  // Only open cards are listed (index on workspace + status); the anti-reflex state comes from the store's
  // history summary, so no request loads the decided history.
  async function loadWorkspaceDecisions(workspaceFolder, phase) {
    const benchmark = readTimer('cards.');
    const mark = (name, detail) => { benchmark?.(name); phase(name, detail); };
    let synced = await listSync(workspaceFolder, mark);
    let autoAttempted = false;
    const autoDecided = await runAutoDecisions(ctx.dataDir, workspaceFolder, (card, optionId) => {
      autoAttempted = true;
      return executeDecision(card, optionId, ctx.dataDir, '', undefined);
    });
    mark('auto');
    // Any claimed auto-decision mutates the store revision even if execution fails and reverts to pending.
    const autoMutated = autoAttempted || autoDecided.length > 0;
    const preloadedSummary = autoMutated ? undefined : synced?.[DECISION_SYNC_SUMMARY];
    const { created, summary: evaluated } = await evaluatePolicyUpgrades(ctx.dataDir, workspaceFolder, { preloadedSummary });
    mark('upgrade');
    // The policy cutoff only affects streaks. Anti-reflex counts are valid
    // for the same revision, including when another client answered during sync.
    if (autoMutated || created.length || synced.revision !== evaluated.revision) {
      synced = await listPendingDecisions(ctx.dataDir, workspaceFolder);
    }
    const pending = synced.items;
    mark('pending');
    const summary = synced.revision === evaluated.revision ? evaluated : await getDecisionHistorySummary(ctx.dataDir, workspaceFolder);
    mark('summary');
    const items = await Promise.all(pending.map(listView));
    mark('present');
    return { synced, summary, items };
  }
  /** `scope=all` spans every enabled workspace; only a human session may read across workspaces. */
  const wantsAllScope = (req) => req.query?.scope === 'all';
  const allScopeAllowed = (req) => !req.mcpIntegration && !req.widgetAccess && !isAgentSessionRequest(req);
  /** Stamps the owning workspace so the client can label each card with its project. */
  const stampWorkspace = (card, target) => ({
    ...card,
    workspaceFolder: card.workspaceFolder || target.home,
    ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
    ...(target.workspaceFile ? { workspaceFile: target.workspaceFile } : {}),
  });
  async function loadAllWorkspacesDecisions(phase) {
    const targets = listEnabledWorkspaceHomes();
    phase('targets');
    const perWorkspace = [];
    // Sequential: each pass may write the shared store and run auto-decisions.
    for (const target of targets) {
      try {
        const loaded = await loadWorkspaceDecisions(target.home, phase);
        perWorkspace.push({ target, ...loaded });
      } catch (err) { console.error('[decisions] all-scope load failed for a workspace:', err?.message || err); }
    }
    const revision = Math.max(0, ...perWorkspace.map((w) => Number(w.synced?.revision) || 0));
    return {
      revision,
      summary: {
        humanDecided: perWorkspace.reduce((n, w) => n + (Number(w.summary?.humanDecided) || 0), 0),
        gesturesToday: perWorkspace.reduce((n, w) => n + (Number(w.summary?.gesturesToday) || 0), 0),
      },
      items: perWorkspace.flatMap((w) => w.items.map((c) => stampWorkspace(c, w.target))),
    };
  }
  /**
   * Cheap read behind the chat banners and chat list marks: stored pending cards only, without the
   * sync, auto-decide and policy passes of the full list, which take seconds on a busy server.
   */
  async function loadPendingOnly(req, phase) {
    const targets = wantsAllScope(req) ? listEnabledWorkspaceHomes() : [{ home: cwd(req) }];
    const view = req.query.view;
    const homes = targets.map(target => target.home);
    phase('targets');
    let lists;
    try {
      lists = await listPendingDecisionViews(ctx.dataDir, homes, view);
    } catch (error) {
      // Split oversized replies without widening scope or dropping the field filter.
      if (error?.details?.operation !== 'result_too_large' || homes.length < 2) throw error;
      lists = await Promise.all(homes.map(async home => (await listPendingDecisionViews(ctx.dataDir, [home], view))[0]));
    }
    phase('store');
    return view === 'badges'
      ? lists.flatMap((rows, i) => rows.map(row => stampWorkspace(row, targets[i])))
      : lists.flat();
  }
  app.get('/api/decisions', async (req, res) => {
    const phase = startDecisionTiming(req, res);
    observeJson(res, 'cards.');
    const access = readTimer('cards.');
    replayEffects();
    try {
      if (req.query?.view === 'pending' || req.query?.view === 'badges') {
        if (wantsAllScope(req) && !allScopeAllowed(req)) return res.status(403).json({ ok: false, error: 'Human session required' });
        phase('access');
        const items = await loadPendingOnly(req, phase);
        phase('present');
        return res.json({ ok: true, items });
      }
      const { policy } = readAutonomyState(ctx.dataDir);
      let base; let summary; let items;
      if (wantsAllScope(req)) {
        if (!allScopeAllowed(req)) return res.status(403).json({ ok: false, error: 'Human session required' });
        phase('access');
        const loaded = await loadAllWorkspacesDecisions(phase);
        base = { ok: true, revision: loaded.revision, scope: 'all' };
        ({ summary, items } = loaded);
      } else {
        const workspace = cwd(req);
        access?.('access');
        phase('access');
        const loaded = await loadWorkspaceDecisions(workspace, phase);
        base = loaded.synced;
        ({ summary, items } = loaded);
      }
      if (req.query?.review === '1') {
        // Server-side review mode: one triage card at a time, the oldest pending one, identical for every client.
        const head = triageReviewHead(items);
        const pendingTriage = items.filter((c) => c.kind === head?.kind).length;
        return res.json({ ...base, items: head ? [head] : [], review: { headId: head?.id || null, pending: pendingTriage }, autonomy: antiReflexFromSummary(summary, policy) });
      }
      return res.json({ ...base, items, autonomy: antiReflexFromSummary(summary, policy) });
    }
    catch (err) { return res.status(500).json({ ok: false, error: err.message }); }
  });
  // History of resolved cards, including automatic decisions with their undo window.
  app.get('/api/decisions/history', async (req, res) => {
    try {
      const limit = Number(req.query.limit) || 50;
      if (wantsAllScope(req)) {
        if (!allScopeAllowed(req)) return res.status(403).json({ ok: false, error: 'Human session required' });
        // First page per workspace, merged newest first; the merged view is not paginated further.
        const pages = await Promise.all(listEnabledWorkspaceHomes().map(async (target) => {
          const page = await listDecisionHistory(ctx.dataDir, target.home, { limit }).catch(() => ({ items: [] }));
          return page.items.map((c) => stampWorkspace(c, target));
        }));
        const at = (c) => String(c.decidedAt || c.updatedAt || c.createdAt || '');
        const merged = pages.flat().sort((a, b) => at(b).localeCompare(at(a))).slice(0, limit);
        const items = await Promise.all(merged.map(listView));
        return res.json({ ok: true, items, nextCursor: '' });
      }
      const page = await listDecisionHistory(ctx.dataDir, cwd(req), { cursor: String(req.query.cursor || ''), limit });
      const items = await Promise.all(page.items.map(listView));
      return res.json({ ok: true, items, nextCursor: page.nextCursor });
    } catch (err) { return res.status(500).json({ ok: false, error: err.message }); }
  });
  app.get('/api/decisions/metrics', async (req, res) => {
    try {
      let all;
      if (wantsAllScope(req)) {
        if (!allScopeAllowed(req)) return res.status(403).json({ ok: false, error: 'Human session required' });
        const lists = await Promise.all(listEnabledWorkspaceHomes().map((target) => listDecisions(ctx.dataDir, target.home)));
        all = lists.flat();
      } else {
        all = await listDecisions(ctx.dataDir, cwd(req));
      }
      return res.json({ ok: true, metrics: computeDecisionMetrics(all), stats: computeDecisionStats(all) });
    } catch (err) { return res.status(500).json({ ok: false, error: err.message }); }
  });
  app.get('/api/decisions/policy', (req, res) => res.json({ ok: true, ...readAutonomyState(ctx.dataDir) }));
  // Thresholds are editable by a human only; the auto-decide kind list changes solely through a `policy_upgrade` card.
  app.put('/api/decisions/policy', (req, res) => {
    if (!isHumanDecisionRequest(req)) return res.status(403).json({ ok: false, error: 'Human session required' });
    const state = readAutonomyState(ctx.dataDir);
    const body = req.body || {};
    for (const key of ['upgradeThreshold', 'dailyGestureLimit', 'controlEvery', 'undoWindowMs', 'triageDailyLimit']) {
      if (body[key] !== undefined) state.policy[key] = body[key];
    }
    writeAutonomyState(ctx.dataDir, state);
    return res.json({ ok: true, ...readAutonomyState(ctx.dataDir) });
  });
  // "Explain" toggle. Unset means on whenever an HTTP-only title provider is configured.
  app.get('/api/decisions/explain/settings', (req, res) => {
    try { return res.json({ ok: true, settings: getDecisionExplainSettings() }); }
    catch (err) { return res.status(500).json({ ok: false, error: err.message }); }
  });
  app.put('/api/decisions/explain/settings', (req, res) => {
    if (!isHumanDecisionRequest(req)) return res.status(403).json({ ok: false, error: 'Human session required' });
    const enabled = req.body?.enabled;
    if (enabled !== null && typeof enabled !== 'boolean') return res.status(400).json({ ok: false, error: 'enabled must be boolean or null' });
    try { return res.json({ ok: true, settings: saveDecisionExplainEnabled(enabled) }); }
    catch (err) { return res.status(500).json({ ok: false, error: err.message }); }
  });
  // Advisory explanation of one card: deterministic freshness always, the AI sections only on this
  // explicit human request. Read-only towards the card: it never changes options, risk, status or revision.
  app.post('/api/decisions/:id/explain', async (req, res) => {
    if (!isHumanDecisionRequest(req)) return res.status(403).json({ ok: false, error: 'Human session required' });
    try {
      const card = await getDecision(ctx.dataDir, req.params.id);
      if (!card || !samePath(card.workspaceFolder, cwd(req))) return res.status(404).json({ ok: false, error: 'Decision not found' });
      const service = ctx.decisionExplainService || getDecisionExplainService();
      return res.json(await service.explain(ctx.dataDir, card, {
        lang: String(req.body?.lang || ''), generate: req.body?.generate !== false,
      }));
    } catch (err) { return res.status(500).json({ ok: false, error: err.message }); }
  });
  // Read model of one card (names, question, effects, continuation state) and its paginated event history.
  app.get('/api/decisions/:id/screenshots/:shotId', async (req, res) => {
    try {
      const card = await getDecision(ctx.dataDir, req.params.id);
      if (!card || !samePath(card.workspaceFolder, cwd(req))) return res.status(404).json({ ok: false, error: 'Decision not found' });
      const file = resolveDecisionScreenshotFile(ctx.dataDir, card, req.params.shotId);
      res.setHeader('Cache-Control', 'private, max-age=86400');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', file.mime);
      res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(file.filename)}"`);
      return res.end(fs.readFileSync(file.filePath));
    } catch (error) {
      const status = Number(error?.status) || 400;
      return res.status(status).json({ ok: false, error: error?.message || 'Screenshot unavailable', code: error?.code });
    }
  });
  app.get('/api/decisions/:id', async (req, res) => {
    try {
      const card = await getDecision(ctx.dataDir, req.params.id);
      if (!card || !samePath(card.workspaceFolder, cwd(req))) return res.status(404).json({ ok: false, error: 'Decision not found' });
      return res.json({ ok: true, decision: await present(card) });
    } catch (err) { return res.status(500).json({ ok: false, error: err.message }); }
  });
  app.get('/api/decisions/:id/events', async (req, res) => {
    try {
      const card = await getDecision(ctx.dataDir, req.params.id);
      if (!card || !samePath(card.workspaceFolder, cwd(req))) return res.status(404).json({ ok: false, error: 'Decision not found' });
      const page = await listDecisionEvents(ctx.dataDir, card.id, { cursor: Number(req.query.cursor) || 0, limit: Number(req.query.limit) || 50 });
      return res.json({ ok: true, items: page.items, nextCursor: page.nextCursor });
    } catch (err) { return res.status(500).json({ ok: false, error: err.message }); }
  });
  // Human-only retry of a failed/stranded continuation. Never changes the chosen option and never bypasses
  // the scheduler gates; calling it on a settled continuation is a no-op that returns the current state.
  app.post('/api/decisions/:id/continuation/retry', async (req, res) => {
    if (!isHumanDecisionRequest(req)) return res.status(403).json({ ok: false, error: 'Human session required' });
    try {
      const card = await getDecision(ctx.dataDir, req.params.id);
      if (!card || !samePath(card.workspaceFolder, cwd(req))) return res.status(404).json({ ok: false, error: 'Decision not found' });
      if (card.status !== 'decided' || !card.continuation) return res.status(409).json({ ok: false, code: 'CONFLICT', error: 'No continuation to retry' });
      const next = await applyDecisionContinuation(ctx.dataDir, card.id, { force: true });
      // The same human action re-arms post-response effects that gave up after their retry limit.
      if (card.postEffects?.status === 'failed') await effects.retry?.(card.id);
      return res.json({ ok: true, decision: await present(next || card) });
    } catch (err) { return res.status(500).json({ ok: false, error: err.message }); }
  });
  // Human-only manual retry of post-response effects (failed, or terminal after the retry limit). Resets the
  // attempt counter; every effect is idempotent, so a retry of settled work only re-checks it.
  app.post('/api/decisions/:id/effects/retry', async (req, res) => {
    if (!isHumanDecisionRequest(req)) return res.status(403).json({ ok: false, error: 'Human session required' });
    try {
      const card = await getDecision(ctx.dataDir, req.params.id);
      if (!card || !samePath(card.workspaceFolder, cwd(req))) return res.status(404).json({ ok: false, error: 'Decision not found' });
      if (card.status !== 'decided' || !card.postEffects || card.postEffects.status === 'done') {
        return res.status(409).json({ ok: false, code: 'CONFLICT', error: 'No post-response effects to retry' });
      }
      const job = await effects.retry(card.id);
      if (job) await withinBudget(job.done, inlineBudgetMs);
      return res.json({ ok: true, decision: await present((await getDecision(ctx.dataDir, card.id)) || card) });
    } catch (err) { return res.status(500).json({ ok: false, error: err.message }); }
  });
  app.post('/api/decisions/:id/undo', async (req, res) => {
    if (!isHumanDecisionRequest(req)) return res.status(403).json({ ok: false, error: 'Human session required' });
    try {
      const card = await getDecision(ctx.dataDir, req.params.id);
      if (!card || !samePath(card.workspaceFolder, cwd(req))) return res.status(404).json({ ok: false, error: 'Decision not found' });
      const result = await undoAutoDecision(ctx.dataDir, card);
      return res.status(result.ok ? 200 : 409).json(result);
    } catch (err) { return res.status(500).json({ ok: false, error: err.message }); }
  });
  // Explicit reconciliation of a stranded claim (crash between claim and outcome). Never automatic: a live
  // request or another server process may still be running the effect. The effect re-checks the subject CAS,
  // so re-running it after it already took effect ends as stale instead of applying twice.
  app.post('/api/decisions/:id/reopen', async (req, res) => {
    if (!isHumanDecisionRequest(req)) return res.status(403).json({ ok: false, error: 'Human session required' });
    const { expectedRevision } = req.body || {};
    if (!Number.isSafeInteger(expectedRevision)) return res.status(400).json({ ok: false, error: 'expectedRevision required' });
    try {
      const card = await getDecision(ctx.dataDir, req.params.id);
      if (!card || !samePath(card.workspaceFolder, cwd(req))) return res.status(404).json({ ok: false, error: 'Decision not found' });
      const age = Date.now() - Date.parse(card.claimedAt || '');
      if (card.status !== 'deciding' || card.revision !== expectedRevision) {
        return res.status(409).json({ ok: false, code: 'CONFLICT', error: 'Decision is not a stranded claim' });
      }
      if (!(age >= (ctx.claimLeaseMs ?? DEFAULT_CLAIM_LEASE_MS))) {
        return res.status(409).json({ ok: false, code: 'CONFLICT', error: 'Claim is still within its lease' });
      }
      const reopened = await changeDecision(ctx.dataDir, card.id, expectedRevision, 'pending', {}, 'deciding');
      if (!reopened) return res.status(409).json({ ok: false, code: 'CONFLICT', error: 'Decision changed' });
      return res.json({ ok: true, decision: reopened });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });
  // Human-only archive/dismiss of a pending card that is no longer relevant or cannot be applied.
  app.post('/api/decisions/:id/dismiss', async (req, res) => {
    if (!isHumanDecisionRequest(req)) return res.status(403).json({ ok: false, error: 'Human session required' });
    const { expectedRevision } = req.body || {};
    if (!Number.isSafeInteger(expectedRevision)) return res.status(400).json({ ok: false, error: 'expectedRevision required' });
    try {
      const workspaceFolder = cwd(req);
      const card = await getDecision(ctx.dataDir, req.params.id);
      if (!card || card.workspaceFolder !== workspaceFolder) return res.status(404).json({ ok: false, error: 'Decision not found' });
      if (card.status !== 'pending' || card.revision !== expectedRevision) {
        return res.status(409).json({ ok: false, code: 'CONFLICT', error: 'Decision is stale' });
      }
      const dismissedAt = new Date().toISOString();
      const archived = await changeDecision(ctx.dataDir, card.id, expectedRevision, 'stale', {
        dismissedAt, dismissedBy: { kind: 'human-session' },
      });
      if (!archived) return res.status(409).json({ ok: false, code: 'CONFLICT', error: 'Decision changed' });
      return res.json({ ok: true, decision: archived });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });
  /**
   * Human resolves run one at a time per workspace so the anti-reflex checks (daily gesture cap, every-Nth control
   * card) and the decided write that feeds them cannot interleave across concurrent requests.
   */
  const resolveTails = new Map();
  const serializeResolve = (key, task) => {
    const run = (resolveTails.get(key) || Promise.resolve()).then(task, task);
    const tail = run.catch(() => {});
    resolveTails.set(key, tail);
    void tail.then(() => { if (resolveTails.get(key) === tail) resolveTails.delete(key); });
    return run;
  };
  app.post('/api/decisions/:id', (req, res) => {
    let key = '';
    try { key = cwd(req); } catch { /* the handler reports the same failure */ }
    return serializeResolve(key, () => resolveDecision(req, res));
  });
  async function resolveDecision(req, res) {
    replayEffects();
    if (!isHumanDecisionRequest(req)) return res.status(403).json({ ok: false, error: 'Human session required' });
    const { optionId, expectedRevision } = req.body || {};
    if (typeof optionId !== 'string' || !Number.isSafeInteger(expectedRevision)) {
      return res.status(400).json({ ok: false, error: 'optionId and expectedRevision required' });
    }
    try {
      const workspaceFolder = cwd(req);
      const card = await getDecision(ctx.dataDir, req.params.id);
      if (!card || card.workspaceFolder !== workspaceFolder) return res.status(404).json({ ok: false, error: 'Decision not found' });
      if (card.status !== 'pending' || card.revision !== expectedRevision) {
        return res.status(409).json({ ok: false, code: 'CONFLICT', error: 'Decision is stale' });
      }
      if (optionId === MULTI_ANSWER_ID) {
        if (!validMultiOptionIds(card, req.body?.optionIds)) return res.status(400).json({ ok: false, code: 'VALIDATION', error: 'Choose one or more options of this card' });
        // Several answers are a deliberate act: never a swipe and never a spoken shortcut.
        if (req.body?.gesture === true || req.body?.source === 'voice') return res.status(403).json({ ok: false, error: 'Explicit human action required' });
      } else if (optionId !== OTHER_ANSWER_ID && !card.options.some((option) => option.id === optionId)) return res.status(400).json({ ok: false, error: 'Unknown option' });
      const projectPermission = projectPermissionPolicy(card.kind);
      if (projectPermission && !validProjectChoice(card, optionId, req.body)) {
        return res.status(400).json({ ok: false, code: 'VALIDATION', error: 'Choose a valid action on this card' });
      }
      // A spoken answer (client-marked `source: 'voice'`) only adds refusals on top of the human-session check:
      // touch-only matters always, human-only kinds unless full voice authority and its confirmation hold.
      const voiceSource = req.body?.source === 'voice';
      if (voiceSource) {
        const verdict = evaluateVoiceDecisionRequest({ card, optionId, voice: req.body?.voice, authority: readVoiceAuthorityPolicy(ctx.dataDir) });
        try {
          appendVoiceAuthorityAudit(ctx.dataDir, {
            event: 'resolve', cardId: card.id, kind: card.kind, optionId, workspaceFolder,
            outcome: verdict.ok === false ? 'refused' : 'allowed', ...(verdict.ok === false ? { code: verdict.code } : { tier: verdict.tier }),
          });
        } catch { /* the audit write must not turn a refusal into a 500 */ }
        if (verdict.ok === false) return res.status(verdict.status).json({ ok: false, code: verdict.code, error: 'Voice cannot decide this card', ...(verdict.matter ? { matter: verdict.matter } : {}) });
      }
      // Anti-reflex: daily gesture cap and control cards that need the details opened.
      const summary = await getDecisionHistorySummary(ctx.dataDir, workspaceFolder);
      const { policy } = readAutonomyState(ctx.dataDir);
      const reflex = antiReflexFromSummary(summary, policy);
      const gesture = req.body?.gesture === true;
      if (gesture && (projectPermission || ['settings_change', 'doc_proposal'].includes(card.kind))) return res.status(403).json({ ok: false, error: 'Explicit human action required' });
      if (gesture && summary.gesturesToday >= policy.dailyGestureLimit) {
        return res.status(429).json({ ok: false, code: 'GESTURE_LIMIT', error: 'Daily gesture limit reached; use the buttons' });
      }
      if (reflex.nextIsControl && (gesture || req.body?.detailsOpened !== true)) {
        return res.status(400).json({ ok: false, code: 'DETAILS_REQUIRED', error: 'Control card: open the details first' });
      }
      // Atomic claim: only one concurrent POST wins pending -> deciding; the effect runs only for the winner.
      const claimed = await changeDecision(ctx.dataDir, card.id, expectedRevision, 'deciding', { claimedAt: new Date().toISOString() });
      if (!claimed) return res.status(409).json({ ok: false, code: 'CONFLICT', error: 'Decision is stale' });
      // Multi-step effects (triage packages) record progress on the claimed card and advance this revision.
      const claim = { revision: claimed.revision };
      const leaveClaim = (status, details, event) => changeDecision(ctx.dataDir, card.id, claim.revision, status, details, 'deciding', event);
      let result;
      try {
        result = await withTodoChangeNotificationsSuppressed(() => executeDecision(card, optionId, ctx.dataDir, req.body?.reason, req, claim));
      } catch (error) {
        // The effect may have failed before or after writing; its own subject CAS makes a retry safe, so re-open the card.
        await leaveClaim(error?.code === 'CONFLICT' ? 'stale' : 'pending', {}).catch(() => {});
        throw error;
      }
      if (!result.ok) {
        const conflict = result.reason === 'stale' || result.reason === 'conflict';
        await leaveClaim(conflict ? 'stale' : 'pending', result.cardDetails || {});
        return res.status(conflict ? 409 : 400).json({
          ok: false, code: conflict ? 'CONFLICT' : 'VALIDATION', error: result.reason,
          ...(result.detail ? { detail: String(result.detail) } : {}),
          ...(result.staleReason ? { staleReason: String(result.staleReason) } : {}),
          ...(Array.isArray(result.stepsDone) ? { stepsDone: result.stepsDone } : {}),
        });
      }
      const decidedAt = new Date().toISOString();
      const decided = await leaveClaim('decided', { optionId, response: result.response || { text: String(req.body?.reason || '').slice(0, 4000) }, decidedAt, decidedBy: { kind: 'human-session' },
        ...(result.continuation ? { continuation: result.continuation } : {}),
        decisionMeta: { gesture, detailsOpened: req.body?.detailsOpened === true, openedMs: Number.isFinite(req.body?.openedMs) ? Math.max(0, req.body.openedMs) : null, ...(voiceSource ? { source: 'voice' } : {}) },
        postEffects: queuedPostEffects(decidedAt) },
      answeredEvent(optionId, result, decidedAt));
      if (!decided) return res.status(409).json({ ok: false, code: 'CONFLICT', error: 'Decision is stale' });
      audit(ctx.dataDir, decided);
      // The answer and its effects marker are durable now. The continuation and the card sync run after the
      // response (lib/decisions/decision-effects.js); a fast continuation still makes it into this response.
      const job = effects.run(decided.id);
      const applied = await withinBudget(job.continuation, inlineBudgetMs, BUDGET_EXCEEDED);
      // A slow continuation is still running in the effects runner: answer `running`, not retryable. The
      // continuation CAS would refuse a second applier anyway; this only keeps the UI from offering "Retry".
      const running = applied === BUDGET_EXCEEDED && effects.isRunning?.(decided.id) === true;
      const view = applied && applied !== BUDGET_EXCEEDED && applied.id === decided.id ? applied : decided;
      return res.json({ ok: true, decision: await presentDecision(ctx.dataDir, view, { running }) });
    } catch (err) {
      if (err?.code === 'CONFLICT') {
        return res.status(409).json({ ok: false, code: 'CONFLICT', error: 'Decision is stale' });
      }
      return res.status(500).json({ ok: false, error: err.message });
    }
  }
}
