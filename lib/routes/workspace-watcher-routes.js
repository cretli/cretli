/**
 * REST routes for the per-workspace Workspace Watcher.
 *
 * The watcher is keyed by the normalized workspace folder. Reads never create a
 * row (a missing row answers as an `off` default); writes are explicit through
 * PATCH/DELETE. This is the transport the settings UI and the remote MCP client
 * share; the actual semantics live in `lib/workspace-watcher-control.js`.
 */

import { startWatcherReadTiming } from '../watcher-read-timing.js';
import { registerTodoHomeGuard, resolveRequestTodoHome } from '../todo-home-http.js';
import path from 'node:path';
import { loadSettings } from '../persist/settings.js';
import { resolveTodoHomeFromSettings } from '../todo-home.js';
import { scopeFolderOf, workspaceScopeMiddleware } from '../workspace-scope.js';
import {
  applyWorkspaceWatcherPatch,
  archiveWorkspaceWatcherScoutProfile,
  clearWorkspaceWatcherStop,
  claimNextWorkspaceWatcherTodo,
  createWorkspaceWatcherScoutProfile,
  createWorkspaceWatcherScoutProfileFromTemplate,
  deleteWorkspaceWatcher,
  duplicateWorkspaceWatcherScoutProfile,
  ensureWorkspaceWatcherPinnedChat,
  getWorkspaceWatcherPinnedChat,
  getWorkspaceWatcherScoutHistory,
  getWorkspaceWatcherBlockedView,
  getWorkspaceWatcherScoutProfile,
  getWorkspaceWatcherSharedView,
  listWorkspaceWatcherScoutProfiles,
  listWorkspaceWatcherScoutTemplates,
  previewWorkspaceWatcherScoutProfile,
  previewWorkspaceWatcherScoutProfileDraft,
  previewWorkspaceWatcherScoutRestoreDiff,
  toWorkspaceWatcherHttpView,
  resolveWatcherClaimOwner,
  recordWorkspaceWatcherFindings,
  recoverWorkspaceWatcherTodoForOperator,
  releaseDoingWorkspaceWatcherTodoForOperator,
  reportWorkspaceWatcherCycle,
  resetWorkspaceWatcherPlanRequests,
  restoreWorkspaceWatcherScoutProfileFromTemplate,
  runWorkspaceWatcherCycleNow,
  runWorkspaceWatcherScoutFindings,
  runWorkspaceWatcherScoutNow,
  runWorkspaceWatcherTick,
  saveWorkspaceWatcherTodoPlanDraft,
  updateWorkspaceWatcherScoutProfile,
} from '../workspace-watcher-control.js';
import { listTodos } from '../persist/todos-store.js';
import { buildTodoIndex, readTodoParentId } from '../todo-tree.js';
import { getWorktreeRecord } from '../persist/worktree-registry-persist.js';
import { refreshStaleTreeBeforeLeaf } from '../worktree-tree-leaf.js';
import { buildWorktreeActiveAgentCheck } from '../workspace-watcher-worktree.js';
import { probeChatRunLiveness } from '../chat-run-service.js';
import { getWorkspaceWatcherStats } from '../workspace-watcher-stats.js';
import { broadcastWorkspaceWatcherChanged } from '../workspace-watcher-live.js';
import { suggestExecutionSettings } from '../execution-settings-suggest.js';
import { resolveExecutionSettingsView } from '../execution-settings.js';
import { saveExecutionSettings } from '../persist/execution-settings-persist.js';
import { readDelegationSettingsState, writeDelegationSettings } from '../delegation-settings-service.js';
import {
  getWorkspaceWatcherRuntimeStatus,
  setWorkspaceWatcherStartsEnabled,
} from '../workspace-watcher-runtime-control.js';
import { registerModelPickOverrideRoutes } from './model-pick-override-routes.js';
import { decideFeedbackTriage, listFeedbackTriage } from '../feedback-triage.js';
import { decideDuplicateProposal, listDuplicateProposals } from '../workspace-watcher-duplicate-review.js';
import { findStaleWorktreeFiles } from '../integration/stale-worktree-diagnostic.js';

/**
 * @param {unknown} err
 * @returns {400 | 503}
 */
function workspaceWatcherMutationStatus(/** @type {Record<string, any>} */ err) {
  return String(err?.code || '') === 'WORKSPACE_WATCHERS_LOCKED' ? 503 : 400;
}

/**
 * HTTP status for a Scout profile operation: a server-owned revision CAS is a
 * 409, an absent profile is a 404, everything else is a client error (503 when
 * the watcher document itself is locked).
 *
 * @param {unknown} err
 * @returns {400 | 404 | 409 | 503}
 */
function workspaceScoutProfileStatus(/** @type {Record<string, any>} */ err) {
  const code = String(err?.code || '');
  if (code === 'CONFLICT') return 409;
  if (code === 'NOT_FOUND') return 404;
  if (code === 'WORKSPACE_WATCHERS_LOCKED') return 503;
  return 400;
}

/**
 * @param {import('express').Express} app
 * @param {{ dataDir: string, loadSettings?: () => Record<string, any>, modelOverridesFile?: any }} ctx
 */
export function registerWorkspaceWatcherRoutes(app, ctx) {
  const readSettings = typeof ctx.loadSettings === 'function' ? ctx.loadSettings : loadSettings;
  // Per-workspace routes need an explicit scope; there is no fallback to the global selection.
  // Server-wide maintenance (`runtime-control`) stays scope-free.
  if (typeof app?.use === 'function') {
    app.use(
      ['/api/workspace-watcher', '/api/execution-settings', '/api/delegation-settings'],
      workspaceScopeMiddleware({
        loadSettings: readSettings,
        skip: (req) => req.path.startsWith('/runtime-control') && req.baseUrl === '/api/workspace-watcher',
      }),
    );
  }
  registerTodoHomeGuard(app, '/api/workspace-watcher', readSettings);

  function watcherCwd(req) {
    const home = resolveRequestTodoHome(req, '');
    if (home) return home;
    const folder = scopeFolderOf(req.requestScope, (input) => resolveTodoHomeFromSettings(input, readSettings()));
    if (!folder) throw Object.assign(new Error('The workspace folder could not be determined.'), { status: 400, code: 'workspace-scope-required' });
    return path.resolve(folder);
  }

  app.get('/api/workspace-watcher/stale-files', async (req, res) => {
    try {
      const requested = Number.parseInt(req.query.commits, 10);
      const report = await findStaleWorktreeFiles(watcherCwd(req), Number.isFinite(requested) ? requested : 20);
      return res.json({ ok: true, ...report });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'stale worktree diagnostic failed' });
    }
  });

  // Server-wide maintenance gate shared by every workspace and harness.
  app.get('/api/workspace-watcher/runtime-control', (_req, res) => {
    try {
      return res.json({ ok: true, runtimeControl: getWorkspaceWatcherRuntimeStatus({ dataDir: ctx.dataDir }) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'workspace watcher runtime status failed' });
    }
  });

  app.patch('/api/workspace-watcher/runtime-control', (req, res) => {
    try {
      const body = req.body || {};
      const setting = setWorkspaceWatcherStartsEnabled({
        dataDir: ctx.dataDir,
        startsEnabled: body.startsEnabled,
      });
      broadcastWorkspaceWatcherChanged();
      return res.json({
        ok: true,
        runtimeControl: getWorkspaceWatcherRuntimeStatus({ dataDir: ctx.dataDir }),
        setting,
      });
    } catch (err) {
      const status = String(err?.code || '') === 'VALIDATION' ? 400 : 500;
      return res.status(status).json({ ok: false, error: err?.message || 'workspace watcher runtime update failed' });
    }
  });

  // Per-workspace execution settings (worktree layout + default mode), shared
  // by the Watcher cycle and the manual todo start. Independent of the watcher.
  app.get('/api/execution-settings', (req, res) => {
    try {
      const cwd = watcherCwd(req);
      return res.json({ ok: true, cwd, ...resolveExecutionSettingsView({ workspaceFolder: cwd, dataDir: ctx.dataDir }) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'execution settings read failed' });
    }
  });

  const patchExecutionSettings = (req, res) => {
    try {
      const cwd = watcherCwd(req);
      saveExecutionSettings(cwd, req.body || {}, { dataDir: ctx.dataDir });
      return res.json({ ok: true, cwd, ...resolveExecutionSettingsView({ workspaceFolder: cwd, dataDir: ctx.dataDir }) });
    } catch (err) {
      const status = String(err?.code || '') === 'VALIDATION' ? 400 : 500;
      return res.status(status).json({ ok: false, error: err?.message || 'execution settings update failed' });
    }
  };
  app.put('/api/execution-settings', patchExecutionSettings);
  app.patch('/api/execution-settings', patchExecutionSettings);

  // Worktree janitor of this workspace: settings, last pass and next run.
  app.get('/api/execution-settings/janitor', async (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const { readWorktreeJanitorStatus } = await import('../worktree-janitor.js');
      return res.json({ ok: true, cwd, janitor: readWorktreeJanitorStatus({ dataDir: ctx.dataDir, workspaceFolder: cwd }) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'janitor status failed' });
    }
  });

  // Start the janitor for this workspace now (`dryRun: true` only lists
  // candidates). A run can take minutes (one diff per dirty worktree), so it
  // runs in the background: 202 here, then poll GET .../janitor until
  // `running` is false. The saved mode stays a ceiling: `off` or the env kill
  // switch still win.
  app.post('/api/execution-settings/janitor/run', async (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const { readWorktreeJanitorStatus, startWorktreeJanitorRun } = await import('../worktree-janitor.js');
      const started = startWorktreeJanitorRun({
        dataDir: ctx.dataDir,
        workspaceFolders: [cwd],
        force: true,
        trigger: 'manual',
        ...(req.body?.dryRun === true ? { apply: false } : {}),
      });
      if (!started) return res.status(409).json({ ok: false, error: 'janitor_busy' });
      return res.status(202).json({ ok: true, cwd, janitor: readWorktreeJanitorStatus({ dataDir: ctx.dataDir, workspaceFolder: cwd }) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'janitor run failed' });
    }
  });

  // Per-workspace delegation options (workspace > CRETLI_DELEGATION_* env >
  // default). `scope=server` fields are visible but not writable. Same service
  // (and the same compare-and-set store write) as the MCP deleg_settings tools.
  app.get('/api/delegation-settings', (req, res) => {
    try {
      const cwd = watcherCwd(req);
      return res.json({ ok: true, cwd, ...readDelegationSettingsState({ workspaceFolder: cwd, dataDir: ctx.dataDir }) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'delegation settings read failed' });
    }
  });

  const patchDelegationSettings = (req, res) => {
    try {
      const cwd = watcherCwd(req);
      // `workspaceFolder` only selects the workspace and the optional
      // `expectedRevision` (from a GET) makes the save a compare-and-set;
      // neither is a setting. Without it the save keeps the old last-write-wins.
      const { workspaceFolder: _folder, expectedRevision, ...patch } = req.body || {};
      const state = writeDelegationSettings({
        workspaceFolder: cwd,
        dataDir: ctx.dataDir,
        patch,
        ...(expectedRevision !== undefined && expectedRevision !== null ? { expectedRevision: String(expectedRevision) } : {}),
        actor: { kind: 'http' },
        source: 'settings-ui',
      });
      const { changes: _changes, previousRevision: _previous, ...view } = state;
      return res.json({ ok: true, cwd, ...view });
    } catch (err) {
      const code = String(err?.code || '');
      if (code === 'CONFLICT') {
        return res.status(409).json({ ok: false, code: 'CONFLICT', error: err?.message || 'delegation settings changed', currentRevision: err?.currentRevision || '' });
      }
      const status = code === 'VALIDATION' ? 400 : 500;
      return res.status(status).json({ ok: false, error: err?.message || 'delegation settings update failed' });
    }
  };
  app.put('/api/delegation-settings', patchDelegationSettings);
  app.patch('/api/delegation-settings', patchDelegationSettings);

  app.get('/api/workspace-watcher', async (req, res) => {
    try {
      const cwd = watcherCwd(req);
      // Frozen shared view: the HTTP projection below only spreads it, never mutates it.
      const mark = startWatcherReadTiming(res);
      const view = await getWorkspaceWatcherSharedView({ dataDir: ctx.dataDir, workspaceFolder: cwd, mark });
      // The worktree suggestion runs `git rev-parse`; only the form-building
      // (full) fetch asks for it, so the live poll never pays for it.
      const withSuggestion = String(req.query?.suggest ?? '') === '1';
      return res.json({
        ok: true,
        cwd,
        ...toWorkspaceWatcherHttpView(view),
        ...(withSuggestion ? { executionSuggest: suggestExecutionSettings(cwd) } : {}),
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'workspace watcher read failed' });
    }
  });

  app.patch('/api/workspace-watcher', (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const watcher = applyWorkspaceWatcherPatch({ dataDir: ctx.dataDir, workspaceFolder: cwd, patch: req.body || {} });
      return res.json({ ok: true, cwd, watcher });
    } catch (err) {
      return res.status(workspaceWatcherMutationStatus(err)).json({
        ok: false,
        error: err?.message || 'workspace watcher update failed',
      });
    }
  });

  // Explicit control endpoints: the todo top bar and the settings panel share
  // them, so "pause" never has to synthesize a full PATCH body.
  app.post('/api/workspace-watcher/pause', (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const watcher = applyWorkspaceWatcherPatch({ dataDir: ctx.dataDir, workspaceFolder: cwd, patch: { paused: true } });
      return res.json({ ok: true, cwd, watcher });
    } catch (err) {
      return res.status(workspaceWatcherMutationStatus(err)).json({
        ok: false,
        error: err?.message || 'workspace watcher pause failed',
      });
    }
  });

  app.post('/api/workspace-watcher/resume', (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const watcher = applyWorkspaceWatcherPatch({ dataDir: ctx.dataDir, workspaceFolder: cwd, patch: { paused: false } });
      return res.json({ ok: true, cwd, watcher });
    } catch (err) {
      return res.status(workspaceWatcherMutationStatus(err)).json({
        ok: false,
        error: err?.message || 'workspace watcher resume failed',
      });
    }
  });

  app.post('/api/workspace-watcher/clear-stop', async (req, res) => {
    try {
      const cwd = watcherCwd(req);
      // A loop-guard stop also clears failures, backoff and parked todos so the watcher does not re-stop at once.
      const result = await clearWorkspaceWatcherStop({ dataDir: ctx.dataDir, workspaceFolder: cwd });
      return res.json({
        ok: true,
        cwd,
        watcher: result.watcher,
        ...(result.unblockedTodoIds ? { unblockedTodoIds: result.unblockedTodoIds } : {}),
      });
    } catch (err) {
      return res.status(workspaceWatcherMutationStatus(err)).json({
        ok: false,
        error: err?.message || 'workspace watcher clear-stop failed',
      });
    }
  });

  app.get('/api/workspace-watcher/pinned-chat', async (req, res) => {
    try {
      const cwd = watcherCwd(req);
      return res.json({ ok: true, cwd, ...(await getWorkspaceWatcherPinnedChat({ dataDir: ctx.dataDir, workspaceFolder: cwd })) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'workspace watcher pinned chat failed' });
    }
  });

  app.post('/api/workspace-watcher/pinned-chat', async (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const result = await ensureWorkspaceWatcherPinnedChat({ dataDir: ctx.dataDir, workspaceFolder: cwd });
      return res.status(result.ok ? 200 : 400).json({ ok: result.ok, cwd, ...result });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'workspace watcher pinned chat failed' });
    }
  });

  // Todos that will not start, grouped by cause with a suggested one-click action.
  app.get('/api/workspace-watcher/blocked', async (req, res) => {
    try {
      const cwd = watcherCwd(req);
      // Cached next to the view (same key and safety TTL), computed with the current clock.
      const blocked = await getWorkspaceWatcherBlockedView({ dataDir: ctx.dataDir, workspaceFolder: cwd });
      return res.json({ ok: true, cwd, ...blocked });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'workspace watcher blocked view failed' });
    }
  });

  // Operator action for a stale tree worktree: archive the old branch, then reset it to the current repository HEAD.
  app.post('/api/workspace-watcher/refresh-worktree', async (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const todoId = String(req.body?.todoId || '').trim();
      if (!todoId) return res.status(400).json({ ok: false, error: 'todoId is required' });
      const registryOptions = { dataDir: ctx.dataDir };
      const doc = await listTodos(ctx.dataDir, cwd);
      const index = buildTodoIndex(Array.isArray(doc?.items) ? doc.items : []);
      let treeRecord = null;
      for (let id = todoId, hops = 0; id && hops < 64 && !treeRecord; hops += 1) {
        treeRecord = getWorktreeRecord(id, registryOptions);
        id = readTodoParentId(index.get(id));
      }
      if (!treeRecord || treeRecord.cleanedAt) return res.status(404).json({ ok: false, error: 'no live worktree for this todo' });
      const result = await refreshStaleTreeBeforeLeaf({
        treeRecord,
        force: true,
        registryOptions,
        hasActiveAgent: buildWorktreeActiveAgentCheck(probeChatRunLiveness),
      });
      broadcastWorkspaceWatcherChanged();
      return res.status(result.refreshed || result.reason === 'fresh' ? 200 : 409).json({ ok: result.refreshed || result.reason === 'fresh', cwd, ...result });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'worktree refresh failed' });
    }
  });

  app.get('/api/workspace-watcher/decisions', async (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const limitRaw = Number(req.query?.limit);
      const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, Math.floor(limitRaw))) : 50;
      const watcher = (await getWorkspaceWatcherSharedView({ dataDir: ctx.dataDir, workspaceFolder: cwd })).watcher;
      const decisions = Array.isArray(watcher?.decisions) ? watcher.decisions.slice(-limit) : [];
      return res.json({ ok: true, cwd, decisions, mode: String(watcher?.mode || 'off'), enabled: watcher?.enabled !== false });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'workspace watcher decisions failed' });
    }
  });

  // Aggregated monitoring stats for the Settings → Workspace Watcher dashboard
  // (throughput, success rate, stop reasons, top harnesses). Reads the bounded
  // cycle history plus the delegation store; never creates a watcher row.
  app.get('/api/workspace-watcher/stats', (req, res) => {
    try {
      const cwd = watcherCwd(req);
      return res.json({
        ok: true,
        cwd,
        ...getWorkspaceWatcherStats({ dataDir: ctx.dataDir, workspaceFolder: cwd }),
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'workspace watcher stats failed' });
    }
  });

  app.delete('/api/workspace-watcher', (req, res) => {
    try {
      const cwd = watcherCwd(req);
      return res.json({ ok: true, cwd, removed: deleteWorkspaceWatcher({ dataDir: ctx.dataDir, workspaceFolder: cwd }) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'workspace watcher delete failed' });
    }
  });

  app.post('/api/workspace-watcher/tick', async (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const result = await runWorkspaceWatcherTick({ dataDir: ctx.dataDir, workspaceFolder: cwd });
      return res.json({ ok: true, cwd, ...result });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'workspace watcher tick failed' });
    }
  });

  app.get('/api/workspace-watcher/feedback-triage', (req, res) => {
    try {
      const cwd = watcherCwd(req);
      return res.json({ ok: true, proposals: listFeedbackTriage(cwd, { dataDir: ctx.dataDir }) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'feedback triage list failed' });
    }
  });

  app.post('/api/workspace-watcher/feedback-triage/:id/decision', async (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const result = await decideFeedbackTriage(cwd, String(req.params.id || ''), String(req.body?.decision || ''), { dataDir: ctx.dataDir });
      return res.status(result.ok ? 200 : 409).json(result);
    } catch (err) {
      return res.status(400).json({ ok: false, error: err?.message || 'feedback triage decision failed' });
    }
  });

  app.get('/api/workspace-watcher/duplicate-review', (req, res) => {
    try {
      const cwd = watcherCwd(req);
      return res.json({ ok: true, proposals: listDuplicateProposals(cwd, { dataDir: ctx.dataDir }) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'duplicate review list failed' });
    }
  });

  app.post('/api/workspace-watcher/duplicate-review/:id/decision', async (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const result = await decideDuplicateProposal(cwd, String(req.params.id || ''), /** @type {'defer'|'dismiss'} */ (String(req.body?.decision || '')), { dataDir: ctx.dataDir });
      return res.status(result.ok ? 200 : 409).json(result);
    } catch (err) {
      return res.status(400).json({ ok: false, error: err?.message || 'duplicate review decision failed' });
    }
  });

  app.post('/api/workspace-watcher/run-cycle', async (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const result = await runWorkspaceWatcherCycleNow({ dataDir: ctx.dataDir, workspaceFolder: cwd });
      return res.json({ ok: true, cwd, ...result });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'workspace watcher cycle failed' });
    }
  });

  // Scout profiles (stage 4a): CRUD + duplicate/archive/preview/history. These
  // are registered before the generic `/scout` handler; express matches exact
  // paths so neither can shadow the other. Every route honors the same
  // `workspaceFolder` from query/body as the rest of the file.
  //
  // Stage 5.2 adds the template catalog, create-from-template, draft preview and
  // the restore diff/apply pair. The literal `/profiles/from-template` and
  // `/profiles/preview-draft` paths are registered before `/profiles/:id` so a
  // literal path can never be parsed as an id.
  app.get('/api/workspace-watcher/scout/templates', (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const result = listWorkspaceWatcherScoutTemplates({ workspaceFolder: cwd });
      return res.json({ ok: true, cwd, ...result });
    } catch (err) {
      return res.status(workspaceScoutProfileStatus(err)).json({
        ok: false,
        error: err?.message || 'workspace scout templates list failed',
      });
    }
  });

  app.get('/api/workspace-watcher/scout/profiles', (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const result = listWorkspaceWatcherScoutProfiles({ dataDir: ctx.dataDir, workspaceFolder: cwd });
      return res.json({ ok: true, cwd, ...result });
    } catch (err) {
      return res.status(workspaceScoutProfileStatus(err)).json({
        ok: false,
        error: err?.message || 'workspace scout profiles list failed',
      });
    }
  });

  app.post('/api/workspace-watcher/scout/profiles', (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const body = req.body || {};
      const profile = body.profile && typeof body.profile === 'object' && !Array.isArray(body.profile)
        ? body.profile
        : body;
      const result = createWorkspaceWatcherScoutProfile({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        profile,
      });
      return res.json({ ok: true, cwd, ...result });
    } catch (err) {
      return res.status(workspaceScoutProfileStatus(err)).json({
        ok: false,
        error: err?.message || 'workspace scout profile create failed',
      });
    }
  });

  app.post('/api/workspace-watcher/scout/profiles/from-template', (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const body = req.body || {};
      const result = createWorkspaceWatcherScoutProfileFromTemplate({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        templateId: String(body.templateId || body.template_id || '').trim(),
        overrides: body.overrides && typeof body.overrides === 'object' && !Array.isArray(body.overrides)
          ? body.overrides
          : undefined,
      });
      return res.json({ ok: true, cwd, ...result });
    } catch (err) {
      return res.status(workspaceScoutProfileStatus(err)).json({
        ok: false,
        error: err?.message || 'workspace scout profile from-template failed',
      });
    }
  });

  app.post('/api/workspace-watcher/scout/profiles/preview-draft', async (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const body = req.body || {};
      const profile = body.profile && typeof body.profile === 'object' && !Array.isArray(body.profile)
        ? body.profile
        : null;
      const result = await previewWorkspaceWatcherScoutProfileDraft({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        profile,
      });
      return res.json({ ok: true, cwd, ...result });
    } catch (err) {
      return res.status(workspaceScoutProfileStatus(err)).json({
        ok: false,
        error: err?.message || 'workspace scout draft preview failed',
      });
    }
  });

  app.get('/api/workspace-watcher/scout/profiles/:id', (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const result = getWorkspaceWatcherScoutProfile({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        scoutId: req.params?.id,
      });
      return res.json({ ok: true, cwd, ...result });
    } catch (err) {
      return res.status(workspaceScoutProfileStatus(err)).json({
        ok: false,
        error: err?.message || 'workspace scout profile read failed',
      });
    }
  });

  app.patch('/api/workspace-watcher/scout/profiles/:id', (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const body = req.body || {};
      const profile = body.profile && typeof body.profile === 'object' && !Array.isArray(body.profile)
        ? body.profile
        : body;
      const result = updateWorkspaceWatcherScoutProfile({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        scoutId: req.params?.id,
        profile,
        expectedRevision: body.expectedRevision ?? body.expected_revision,
      });
      return res.json({ ok: true, cwd, ...result });
    } catch (err) {
      return res.status(workspaceScoutProfileStatus(err)).json({
        ok: false,
        error: err?.message || 'workspace scout profile update failed',
      });
    }
  });

  app.post('/api/workspace-watcher/scout/profiles/:id/duplicate', (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const result = duplicateWorkspaceWatcherScoutProfile({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        scoutId: req.params?.id,
      });
      return res.json({ ok: true, cwd, ...result });
    } catch (err) {
      return res.status(workspaceScoutProfileStatus(err)).json({
        ok: false,
        error: err?.message || 'workspace scout profile duplicate failed',
      });
    }
  });

  app.post('/api/workspace-watcher/scout/profiles/:id/archive', (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const result = archiveWorkspaceWatcherScoutProfile({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        scoutId: req.params?.id,
      });
      return res.json({ ok: true, cwd, ...result });
    } catch (err) {
      return res.status(workspaceScoutProfileStatus(err)).json({
        ok: false,
        error: err?.message || 'workspace scout profile archive failed',
      });
    }
  });

  app.get('/api/workspace-watcher/scout/profiles/:id/preview', async (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const result = await previewWorkspaceWatcherScoutProfile({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        scoutId: req.params?.id,
      });
      return res.json({ ok: true, cwd, ...result });
    } catch (err) {
      return res.status(workspaceScoutProfileStatus(err)).json({
        ok: false,
        error: err?.message || 'workspace scout profile preview failed',
      });
    }
  });

  app.get('/api/workspace-watcher/scout/profiles/:id/restore-diff', (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const result = previewWorkspaceWatcherScoutRestoreDiff({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        scoutId: req.params?.id,
        templateId: String(req.query?.templateId || req.query?.template_id || '').trim() || undefined,
      });
      return res.json({ ok: true, cwd, ...result });
    } catch (err) {
      return res.status(workspaceScoutProfileStatus(err)).json({
        ok: false,
        error: err?.message || 'workspace scout restore diff failed',
      });
    }
  });

  app.post('/api/workspace-watcher/scout/profiles/:id/restore', (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const body = req.body || {};
      const result = restoreWorkspaceWatcherScoutProfileFromTemplate({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        scoutId: req.params?.id,
        expectedRevision: body.expectedRevision ?? body.expected_revision,
        confirm: body.confirm === true,
        templateId: String(body.templateId || body.template_id || '').trim() || undefined,
      });
      return res.json({ ok: true, cwd, ...result });
    } catch (err) {
      return res.status(workspaceScoutProfileStatus(err)).json({
        ok: false,
        error: err?.message || 'workspace scout restore failed',
      });
    }
  });

  app.post('/api/workspace-watcher/scout/profiles/:id/run', async (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const result = await runWorkspaceWatcherScoutNow({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        scoutId: req.params?.id,
      });
      return res.json({ ok: result.ok !== false, cwd, ...result });
    } catch (err) {
      return res.status(workspaceScoutProfileStatus(err)).json({
        ok: false,
        error: err?.message || 'workspace scout profile run failed',
      });
    }
  });

  app.get('/api/workspace-watcher/scout/history', (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const maxRaw = Number(req.query?.max);
      const result = getWorkspaceWatcherScoutHistory({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        scoutId: String(req.query?.scoutId || req.query?.scout_id || '').trim(),
        max: Number.isFinite(maxRaw) ? maxRaw : undefined,
      });
      return res.json({ ok: true, cwd, ...result });
    } catch (err) {
      return res.status(workspaceScoutProfileStatus(err)).json({
        ok: false,
        error: err?.message || 'workspace scout history failed',
      });
    }
  });

  // Scout: a separate periodic read-only scan that proposes work. `action=run`
  // (default) starts a scan now; list/accept/reject/submit manage proposals.
  app.get('/api/workspace-watcher/scout', async (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const maxRaw = Number(req.query?.max);
      const result = await runWorkspaceWatcherScoutFindings({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        action: 'list',
        status: String(req.query?.status || '').trim(),
        category: String(req.query?.category || '').trim(),
        scoutId: String(req.query?.scoutId || req.query?.scout_id || '').trim(),
        max: Number.isFinite(maxRaw) ? maxRaw : undefined,
      });
      return res.json({ ok: true, cwd, ...result });
    } catch (err) {
      return res.status(400).json({ ok: false, error: err?.message || 'workspace scout list failed' });
    }
  });

  app.post('/api/workspace-watcher/scout', async (req, res) => {
    const cwd = watcherCwd(req);
    const body = req.body || {};
    const action = String(body.action || 'run').trim().toLowerCase() || 'run';
    try {
      if (action === 'run') {
        const result = await runWorkspaceWatcherScoutNow({
          dataDir: ctx.dataDir,
          workspaceFolder: cwd,
          scoutId: String(body.scoutId || body.scout_id || '').trim() || undefined,
        });
        return res.json({ ok: result.ok !== false, cwd, ...result });
      }
      const result = await runWorkspaceWatcherScoutFindings({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        action,
        ids: Array.isArray(body.ids) ? body.ids : body.id ? [body.id] : [],
        id: body.id,
        findings: Array.isArray(body.findings) ? body.findings : undefined,
        text: body.text,
        status: body.status,
        category: body.category,
        scoutId: String(body.scoutId || body.scout_id || '').trim(),
        max: body.max,
        sourceChatId: String(body.sourceChatId || body.source_chat_id || '').trim(),
        scanId: String(body.scanId || body.scan_id || '').trim(),
        scoutSubmitToken: String(body.scoutSubmitToken || body.submit_token || body.submitToken || '').trim(),
      });
      return res.json({ ok: result.ok !== false, cwd, ...result });
    } catch (err) {
      const code = String(err?.code || '');
      const status = code === 'VALIDATION' ? 400 : code === 'OUT_OF_SCOPE' ? 403 : 500;
      return res.status(status).json({ ok: false, error: err?.message || 'workspace scout failed' });
    }
  });

  app.post('/api/workspace-watcher/todos/:id/recover', async (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const todoId = String(req.params?.id || '').trim();
      const body = req.body || {};
      const expectedUpdatedAt = String(
        body.expectedUpdatedAt
        || body.expected_updated_at
        || body.todoRevision
        || '',
      ).trim();
      const idempotencyKey = String(body.idempotencyKey || body.idempotency_key || '').trim();
      const result = await recoverWorkspaceWatcherTodoForOperator({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        todoId,
        expectedUpdatedAt,
        idempotencyKey,
      });
      const outcome = String(result.outcome || '');
      if (outcome === 'conflict') return res.status(409).json({ ok: false, cwd, ...result });
      if (outcome === 'api-error' && result.error?.code === 'VALIDATION') {
        return res.status(400).json({ ok: false, cwd, ...result });
      }
      if (outcome === 'blocked' || outcome === 'user-action' || outcome === 'unknown') {
        return res.status(422).json({ ok: false, cwd, ...result });
      }
      if (outcome === 'already-active') return res.status(409).json({ ok: false, cwd, ...result });
      broadcastWorkspaceWatcherChanged();
      return res.json({ ok: result.ok === true, cwd, ...result });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'todo recover failed' });
    }
  });

  app.post('/api/workspace-watcher/todos/:id/release', async (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const todoId = String(req.params?.id || '').trim();
      const body = req.body || {};
      const expectedUpdatedAt = String(
        body.expectedUpdatedAt
        || body.expected_updated_at
        || body.todoRevision
        || '',
      ).trim();
      const idempotencyKey = String(body.idempotencyKey || body.idempotency_key || '').trim();
      const confirmUnknownRelease = body.confirmUnknownRelease === true
        || body.confirm_unknown_release === true
        || body.confirm === true;
      const operatorMessage = String(body.operatorMessage || body.message || '').trim();
      const result = await releaseDoingWorkspaceWatcherTodoForOperator({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        todoId,
        expectedUpdatedAt,
        idempotencyKey,
        confirmUnknownRelease,
        operatorMessage: operatorMessage || undefined,
      });
      const outcome = String(result.outcome || '');
      if (outcome === 'conflict') return res.status(409).json({ ok: false, cwd, ...result });
      if (outcome === 'api-error' && result.error?.code === 'VALIDATION') {
        return res.status(400).json({ ok: false, cwd, ...result });
      }
      if (outcome === 'blocked' || outcome === 'user-action' || outcome === 'recoverable' || outcome === 'not-doing') {
        return res.status(422).json({ ok: false, cwd, ...result });
      }
      if (outcome === 'already-active') return res.status(409).json({ ok: false, cwd, ...result });
      broadcastWorkspaceWatcherChanged();
      return res.json({ ok: result.ok === true, cwd, ...result });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'todo release failed' });
    }
  });

  app.post('/api/workspace-watcher/claim-next', async (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const body = req.body || {};
      const sourceChatId = String(body.sourceChatId || body.source_chat_id || '').trim();
      const requestedClaimChatId = String(body.claimedByChatId || body.claimed_by_chat_id || '').trim();
      if (sourceChatId) {
        /** @type {Record<string, any>} */
        const resolved = await resolveWatcherClaimOwner({
          dataDir: ctx.dataDir,
          workspaceFolder: cwd,
          sourceChatId,
          requestedClaimChatId,
        });
        if (!resolved.ok) {
          const status = resolved.reason === 'no_claimer' ? 400 : 403;
          return res.status(status).json({ ok: false, cwd, reason: resolved.reason });
        }
        const claim = await claimNextWorkspaceWatcherTodo({
          dataDir: ctx.dataDir,
          workspaceFolder: cwd,
          claimedByChatId: resolved.claimedByChatId,
          ttlMs: body.ttlMs,
          maxFailures: Number.isFinite(body.maxFailures) ? Number(body.maxFailures) : undefined,
        });
        return res.json({ ok: true, cwd, ...claim });
      }
      const claimedByChatId = requestedClaimChatId;
      if (!claimedByChatId) {
        return res.status(400).json({ ok: false, cwd, reason: 'no_claimer' });
      }
      const claim = await claimNextWorkspaceWatcherTodo({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        claimedByChatId,
        ttlMs: body.ttlMs,
        maxFailures: Number.isFinite(body.maxFailures) ? Number(body.maxFailures) : undefined,
      });
      return res.json({ ok: true, cwd, ...claim });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'workspace watcher claim failed' });
    }
  });

  app.post('/api/workspace-watcher/reset-plan-requests', (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const result = resetWorkspaceWatcherPlanRequests({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        todoId: String(req.body?.todoId || '').trim(),
      });
      return res.json({ ok: true, cwd, ...result });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'workspace watcher reset failed' });
    }
  });

  app.post('/api/workspace-watcher/findings', (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const result = recordWorkspaceWatcherFindings({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        hash: String(req.body?.hash || req.body?.findingsHash || '').trim(),
        todoId: String(req.body?.todoId || req.body?.todo_id || '').trim(),
        summary: String(
          req.body?.summary
          || req.body?.findingsText
          || req.body?.findings_text
          || '',
        ).trim(),
      });
      return res.json({ ok: true, cwd, ...result });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'workspace watcher findings failed' });
    }
  });

  app.post('/api/workspace-watcher/report', async (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const body = req.body || {};
      const result = await reportWorkspaceWatcherCycle({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        sourceChatId: String(body.sourceChatId || body.source_chat_id || '').trim(),
        outcome: body.outcome,
        todoIds: Array.isArray(body.todoIds) ? body.todoIds : body.todo_ids,
        cycleId: String(body.cycleId || body.cycle_id || '').trim(),
        reportId: String(body.reportId || body.report_id || '').trim(),
        message: body.message,
        reasonCode: body.reasonCode ?? body.reason_code,
        reasonDate: body.reasonDate ?? body.reason_date,
        options: body.options, recommended: body.recommended, why: body.why,
        blockerKey: body.blockerKey ?? body.blocker_key, question: body.question,
      });
      const status = result.ok
        ? 200
        : result.reason === 'no_cycle' ? 404
          : result.reason === 'not_orchestrator' || result.reason === 'cycle_mismatch' ? 403
            : 400;
      return res.status(status).json({ ok: result.ok, cwd, ...result });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'workspace watcher report failed' });
    }
  });

  app.post('/api/workspace-watcher/save-plan', async (req, res) => {
    try {
      const cwd = watcherCwd(req);
      const result = await saveWorkspaceWatcherTodoPlanDraft({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        todoId: req.body?.todoId,
        expectedUpdatedAt: req.body?.expectedUpdatedAt,
        planMarkdown: req.body?.planMarkdown,
        sourceChatId: req.body?.sourceChatId,
      });
      return res.json({ ok: true, cwd, ...result });
    } catch (err) {
      const status = err?.code === 'CONFLICT' ? 409 : err?.code === 'NOT_FOUND' ? 404 : 400;
      return res.status(status).json({ ok: false, error: err?.message || 'workspace watcher plan save failed' });
    }
  });

  // Workspace-scoped audited overrides: same store as the global scope, but the
  // request folder is the scope key and the same revision/ETag guard applies.
  registerModelPickOverrideRoutes(app, {
    basePath: '/api/workspace-watcher/overrides',
    scope: 'workspace',
    filePath: ctx.modelOverridesFile,
    resolveWorkspaceFolder: (req) => watcherCwd(req),
    source: 'workspace-watcher-ui',
  });
}
