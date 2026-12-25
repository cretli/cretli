import { DESKTOP_AGENT_ACTIVE, isDesktopLocked } from '../desktop/agent-lock.js';
import { afterTodoPlanWrite } from '../decisions/todo-plan-approval.js';
/**
 * Operator tools for external MCP clients in `operator` mode
 * (lib/mcp/mcp-external-clients.js): the actions a user otherwise does in the
 * UI — approve a plan, send a message to a chat, stop a run, read run state.
 *
 * They are answered by `/mcp` (lib/routes/mcp-external-routes.js) before the
 * builtin catalog and are never part of it, so chats, delegations and the
 * Watcher inside Cretli cannot see or call them. The "plan is approved by a
 * human only" invariant therefore still holds for every agent Cretli runs; an
 * operator client acts for the user who created its token in Settings.
 */

import { readTodoExecutionState, readTodoParentId } from '../todo-tree.js';
import { findWorkspaceWatcherStaleDoing } from '../workspace-watcher-guardrails.js';
import { readSupervisorStatus } from '../autostart/supervisor-status.js';
import { getAutoBackupStatus } from '../backup/auto-backup.js';
import { loadChatsAsync } from '../persist/chats-persist.js';
import { listTodos, updateTodo } from '../persist/todos-store.js';
import { getTodoRepository } from '../persist/todo-repository.js';
import { cancelChatRun, getChatRunStateForChat, probeChatRunLiveness, startChatRun } from '../chat-run-service.js';
import { normalizeSdkMode } from '../sdk/sdk-mode.ts';
import { getChatAgentTransport } from '../agent-transport.js';
import { buildTodoReviewReadModel, findTodoReviewerForDelegation } from '../todo-review-read.js';
import { todoReviewStateForSubject } from '../todo-review-state.js';
import { isTodoAwaitingIntegration } from '../todo-integration-state.js';
import { getDelegationById, listDelegationsForWorkspace } from '../persist/delegations-persist.js';
import { workspaceIndexKey } from '../persist/delegation-index-fields.js';
import { resolveDelegationRecordVerdict } from '../delegation-verdict.js';
import { parseReviewFindings, summarizeParsedReviewFindings } from '../review-findings-parse.js';
import { paginateDetail } from './builtin/paging.js';
import { findChatByRef } from '../remote-api-client.js';
import { isChatInWorkspace } from './builtin/tool-context.js';
import { getBuiltinMcpRuntimeDeps } from './builtin/runtime-deps.js';
import { resolveDataPath } from '../runtime-paths.js';
import {
  TODO_BLOCKED_REASON_INSUFFICIENT_REVIEWERS,
  blockTodoForInsufficientReviewers,
  clearInsufficientReviewersBlock,
  runPlanReviewerPreflight,
} from '../plan-review-preflight.js';
import {
  applyWorkspaceWatcherPatch,
  clearWorkspaceWatcherStop,
  getWorkspaceWatcherView,
  releaseDoingWorkspaceWatcherTodoForOperator,
} from '../workspace-watcher-control.js';
import { resolveExecutionSettingsView } from '../execution-settings.js';
import { mergeCleanupPatch, saveExecutionSettings } from '../persist/execution-settings-persist.js';
import { requestOperatorServerRestart } from '../routes/dev-actions-routes.js';
import { getWorkspaceWatcher, getWorkspaceWatcherActiveCycles, mutateWorkspaceWatcherRow } from '../persist/workspace-watchers-persist.js';
import { getWorktreeRecord, listWorktreeRecords } from '../persist/worktree-registry-persist.js';
import { discardWorktreeForRefresh } from '../worktree-manager.js';
import { buildWorktreeActiveAgentCheck } from '../workspace-watcher-worktree.js';
import { isWorktreeRecordLive } from '../worktree/worktree-record.ts';
import { WorktreeError } from '../worktree/worktree-errors.ts';
import { refreshTriageQueue } from '../workspace-watcher-triage-signals.js';
import { broadcastWorkspaceWatcherChanged } from '../workspace-watcher-live.js';
import { enqueueMailboxMessage } from '../delegation-mailbox.js';
import { findMailboxByIdempotencyKey } from '../persist/delegation-mailbox-persist.js';
import { readOperatorPlaybook } from './mcp-external-guide.js';
import { MCP_OPERATOR_PROMPT_PROPOSAL_TOOL, callMcpOperatorPromptProposalTool } from './mcp-operator-prompt-proposal-tool.js';
import { createModelPickOverride, readModelPickOverrides, revokeModelPickOverride } from '../persist/model-pick-overrides-persist.js';
import { readModelRoleConfig, writeModelRoleConfig, ModelRoleConfigError } from '../model-role-config-store.js';
import { loadSettings, saveSettings } from '../persist/settings.js';
import { operatorSettingsWriteFields, readOperatorSettingsSection, OPERATOR_SETTINGS_SECTIONS } from './operator-settings-sections.js';
import { saveDelegationSettings } from '../persist/delegation-settings-persist.js';
import { setOperatorGrant } from '../operator/operator-grants.js';
import { applySettingsPatch } from '../routes/settings-routes.js';
import { isWorkspaceWriteRefusal } from '../projects/workspace-write-guard.js';
import { broadcastChatListChanged } from '../chat-list-updates.js';
import { normalizeChatEnabledModels } from '../model-catalog.js';
import { getBuiltinHarnessBackend } from '../agent-harness/builtin-harness-backends.ts';
import { MODEL_PICK_ROLES } from '../model-role-profiles.js';
import { buildHarnessDiagnosticsReport } from '../routes/harness-diagnostics-routes.js';
import { listIntegrateBatches, readIntegrateBatch } from '../integrate-batch.js';
import { acceptWorkspaceWatcherScopeRequest } from '../workspace-watcher-cycle-close.js';
import { parseScopeRequest } from '../todo-parallel-scope.js';
import { confirmWorkspaceTodoIntegration, markTodoIntegrationNoCode } from '../workspace-watcher-integration.js';
import { TODO_INTEGRATION_MAX_REPO_PROOFS } from '../todo-integration-state.js';
import { getIntegrationLock } from '../integration-lock.js';
import { listRegisteredWorkspacesForFolder } from '../workspace-registry-service.js';
import { sanitizeWorkspaces, toPosixPath } from '../persist/workspace-registry.js';
import { createHash } from 'node:crypto';
import { readServerMetrics } from '../server-health/server-metrics.js';
import { evaluateWorkspaceWatcherHostResources } from '../workspace-watcher-scheduler.js';
import { listHarnessCatalog } from '../harness-catalog.js';
import { listHarnessesOutsideAllowlist } from '../workspace-watcher-orchestrator.js';
import fs from 'node:fs';
import path from 'node:path';
import { buildAutomaticRunLabel } from '../prompt-ui-text.js';
import { listUnclassifiedSignatures, redactUnclassifiedText } from '../usage/unclassified-errors.js';
import { addOperatorNote, assertOperatorLease, operatorHandoff, readLatestOperatorEventsByLeaf, recordOperatorEvent, releaseOperatorLease, resolveOperatorNote } from '../persist/operator-journal-persist.js';

const TODO_ID_MIN_PREFIX = 8;
/** Upper bound of `operator_todo_integrated todo_ids` (bulk settle). */
const OPERATOR_INTEGRATED_BULK_MAX = 50;

/**
 * Throughput limits an operator may tune (operator_watcher_limits, and the same
 * keys in operator_watcher_policy). The rest of the policy goes through
 * operator_watcher_policy; mode/enabled/stop reason through
 * operator_watcher_mode. Bounds mirror normalizeWorkspaceWatcherPolicy so a bad value is refused here
 * instead of being silently clamped.
 */
const OPERATOR_WATCHER_LIMITS = Object.freeze({
  maxParallel: { min: 1, max: 12 },
  maxParallelCeiling: { min: 5, max: 12 },
  maxParallelWorktree: { min: 0, max: 12 },
  maxParallelProject: { min: 0, max: 12 },
  maxCyclesPerDay: { min: 1, max: 1000 },
  maxConsecutiveFailures: { min: 1, max: 100 },
  maxSameFindings: { min: 1, max: 100 },
  cooldownMs: { min: 0, max: 3_600_000 },
  backoffBaseMs: { min: 1_000, max: 24 * 3_600_000 },
  backoffCapMs: { min: 1_000, max: 7 * 24 * 3_600_000 },
});


/**
 * Policy fields an operator may patch; `sensitive` ones need a reason. `type`
 * is a shallow shape check done here so a wrong type is refused instead of
 * being silently normalized to a default; ranges are clamped by
 * normalizeWorkspaceWatcherPolicy exactly like a Settings save. The operator
 * acts for the owner who issued its token, so the whole policy is tunable;
 * the numeric limits also accept the bounded OPERATOR_WATCHER_LIMITS check.
 */
const OPERATOR_WATCHER_POLICY_FIELDS = Object.freeze({
  executionMode: { sensitive: false, type: 'string' }, requirePlanApproval: { sensitive: true, type: 'boolean' },
  planApprovalScope: { sensitive: true, type: 'string' }, requireReviewForDone: { sensitive: true },
  requireIndependentReview: { sensitive: true, type: 'boolean' }, reviewGateMaxAttempts: { sensitive: false, type: 'integer' },
  phases: { sensitive: false, type: 'object' }, autoIntegrate: { sensitive: true, type: 'boolean' },
  autoIntegrateMaxPerHour: { sensitive: false, type: 'integer' }, autoIntegrateMaxFailures: { sensitive: false, type: 'integer' },
  autoRestart: { sensitive: true, type: 'boolean' }, allowedHarnesses: { sensitive: false, type: 'string[]' },
  pickRoles: { sensitive: false, type: 'string[]' }, proactivePlanning: { sensitive: false, type: 'object' },
  feedbackTriage: { sensitive: false, type: 'string' }, feedbackTriageMaxPerCycle: { sensitive: false, type: 'integer' },
  feedbackTriageCooldownMs: { sensitive: false, type: 'integer' },
  quietHours: { sensitive: false, type: 'object' }, orchestrator: { sensitive: false, type: 'object' },
  scoutEnabled: { sensitive: false, type: 'boolean' }, scoutIntervalHours: { sensitive: false, type: 'number' },
  scoutAutoCreate: { sensitive: true, type: 'boolean' }, scoutAllowedHarnesses: { sensitive: false, type: 'string[]' },
  scoutCategories: { sensitive: false, type: 'string[]' }, scoutMaxPerDay: { sensitive: false, type: 'integer' },
  scoutMaxPerScan: { sensitive: false, type: 'integer' }, scoutMaxParallel: { sensitive: false, type: 'integer' },
  scoutTestProbe: { sensitive: true, type: 'boolean' }, scoutTestCommand: { sensitive: true, type: 'string[]' },
  recoverIdleOpenChat: { sensitive: false, type: 'boolean' }, unknownEscalationObservations: { sensitive: false, type: 'integer' },
  orphanDoingMinMs: { sensitive: false, type: 'integer' }, autoReadyDeadContainerChild: { sensitive: true, type: 'boolean' },
  duplicateReview: { sensitive: false, type: 'boolean' }, triage: { sensitive: false, type: 'object' },
  // Opt-in post-integration step; sensitive because postIntegrateCommand runs workspace code.
  integration: { sensitive: true, type: 'object' },
  ...Object.fromEntries(Object.keys(OPERATOR_WATCHER_LIMITS).map((key) => [key, { sensitive: false, type: 'limit' }])),
});
/** Worktree fields; every one changes where/how agents write, so all are sensitive. */
const OPERATOR_WATCHER_WORKTREE_FIELDS = Object.freeze({
  dirtyPolicy: true, prepareCommand: true, root: true, namespace: true, branchPrefix: true, directoryPrefix: true,
});
const OPERATOR_WATCHER_WORKTREE_STRING_FIELDS = Object.freeze(['root', 'namespace', 'branchPrefix', 'directoryPrefix']);
/** Worktree janitor fields (execution settings `cleanup`); they decide what gets deleted, so all are sensitive. */
const OPERATOR_WORKTREE_CLEANUP_FIELDS = Object.freeze(['mode', 'intervalMinutes', 'maxRemovals']);
const QUIET_HOURS_CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Shallow type check of one operator policy field (see OPERATOR_WATCHER_POLICY_FIELDS).
 *
 * @param {string} key
 * @param {unknown} value
 * @param {string | undefined} type
 */
function validateOperatorPolicyValue(key, value, type) {
  const fail = (/** @type {string} */ expected) => { throw new OperatorToolError('VALIDATION_ERROR', `${key} must be ${expected}`); };
  if (type === 'boolean' && typeof value !== 'boolean') fail('a boolean');
  if (type === 'string' && typeof value !== 'string') fail('a string');
  if (type === 'integer' && (!Number.isInteger(value) || /** @type {number} */ (value) < 0)) fail('a non-negative integer');
  if (type === 'number' && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) fail('a non-negative number');
  if (type === 'string[]' && !(Array.isArray(value) && value.every((part) => typeof part === 'string'))) fail('an array of strings');
  if (type === 'object' && (!value || typeof value !== 'object' || Array.isArray(value))) fail('an object');
  if (type === 'limit') {
    const bounds = /** @type {Record<string, { min: number, max: number }>} */ (OPERATOR_WATCHER_LIMITS)[key];
    if (!Number.isInteger(value) || /** @type {number} */ (value) < bounds.min || /** @type {number} */ (value) > bounds.max) fail(`an integer ${bounds.min}..${bounds.max}`);
  }
  if (key === 'quietHours') {
    for (const [part, clock] of Object.entries(/** @type {Record<string, unknown>} */ (value))) {
      if (part !== 'start' && part !== 'end') throw new OperatorToolError('VALIDATION_ERROR', `quietHours.${part} is unknown (allowed: start, end)`);
      if (clock !== '' && !(typeof clock === 'string' && QUIET_HOURS_CLOCK.test(clock))) fail('{ start, end } with HH:MM clock values or "" to clear');
    }
  }
  if (key === 'orchestrator') {
    for (const [part, name] of Object.entries(/** @type {Record<string, unknown>} */ (value))) {
      if (part !== 'harness' && part !== 'model') throw new OperatorToolError('VALIDATION_ERROR', `orchestrator.${part} is unknown (allowed: harness, model)`);
      if (typeof name !== 'string') fail('{ harness, model } strings ("" = automatic pick)');
    }
  }
}

/** @param {Record<string, any>} policy */
function pickOperatorPolicy(policy) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const key of Object.keys(OPERATOR_WATCHER_POLICY_FIELDS)) out[key] = policy?.[key];
  out.worktree = Object.fromEntries(Object.keys(OPERATOR_WATCHER_WORKTREE_FIELDS).map((key) => [key, policy?.worktree?.[key]]));
  return out;
}

/**
 * Workspace a watcher/handoff call targets: the client's own, or an optional
 * `workspace` argument that must be in the registry. Mutations still go through
 * the per-workspace operator lease, so this never bypasses it.
 *
 * @param {{ workspaceFolder?: string }} client
 * @param {Record<string, any>} args
 * @returns {string}
 */
function targetWorkspace(client, args) {
  const raw = args.workspace;
  if (raw === undefined || raw === null || raw === '') return String(client.workspaceFolder || '');
  if (typeof raw !== 'string') throw new OperatorToolError('VALIDATION_ERROR', 'workspace must be a string');
  const wanted = canonicalPath(raw);
  if (!wanted) throw new OperatorToolError('NOT_FOUND', 'Workspace is not registered');
  if (wanted === canonicalPath(client.workspaceFolder)) return client.workspaceFolder;
  const settings = loadSettings();
  const posix = toPosixPath(wanted);
  const known = sanitizeWorkspaces(settings?.workspaces).some((entry) => entry.id === posix || canonicalPath(entry.id) === wanted)
    || listRegisteredWorkspacesForFolder(settings, wanted).length > 0;
  if (!known) throw new OperatorToolError('NOT_FOUND', 'Workspace is not registered');
  return wanted;
}

/** @param {string} workspaceFolder */
async function readOperatorPolicy(workspaceFolder) {
  const view = /** @type {any} */ (await getWorkspaceWatcherView({ dataDir: dataDir(), workspaceFolder }));
  const picked = pickOperatorPolicy(view?.watcher?.policy || {});
  // executionMode and worktree live in the execution-settings store; report the effective values.
  const { effective } = resolveExecutionSettingsView({ workspaceFolder, dataDir: dataDir() });
  picked.executionMode = effective.executionMode;
  picked.worktree = Object.fromEntries(Object.keys(OPERATOR_WATCHER_WORKTREE_FIELDS).map((key) => [key, effective.worktree?.[key]]));
  picked.worktreeCleanup = Object.fromEntries(OPERATOR_WORKTREE_CLEANUP_FIELDS.map((key) => [key, effective.cleanup?.[key]]));
  return picked;
}

/** @typedef {{ id: string, title?: string, agentTransport?: string, sdkMode?: string }} OperatorChat */
/** @typedef {{ id: string, title?: string, updatedAt?: string, plan?: { markdown?: string, approvedAt?: string }, reservedBy?: Record<string, any> | null }} OperatorTodo */
const WAIT_DEFAULT_MS = 30_000;
const WAIT_MAX_MS = 55_000;
const WAIT_POLL_MS = 1_000;

export const HANDOFF_DEFAULT_NOTES_LIMIT = 20;
export const HANDOFF_DEFAULT_EVENTS_LIMIT = 20;
export const HANDOFF_NOTE_WINDOW_HOURS = 48;

export const EXTERNAL_OPERATOR_TOOLS = Object.freeze([
  { name: 'operator_settings_get', description: 'List safe Settings sections or read one allowlisted section. Sensitive fields are redacted.', inputSchema: { type: 'object', properties: { section: { type: 'string', enum: OPERATOR_SETTINGS_SECTIONS.map(({ id }) => id) } } } },
  { name: 'operator_settings_set', description: 'Patch fields in a safe Settings section using the same validators and persistence as PATCH /api/settings (section delegation: PATCH /api/delegation-settings for this workspace, e.g. reviewer_policy {code|plan: {selection: auto|fixed_pair, ...}}, review_fanout 1-2, reviewer_pair_enabled, reviewer_pair_members [{harness,model}x2]; null clears a field; section operatorGrants: { G1..G4: true|false } grants or revokes internal operator grants, audited). Requires operator_handoff, confirm:true and a reason.', inputSchema: { type: 'object', properties: { section: { type: 'string', enum: OPERATOR_SETTINGS_SECTIONS.map(({ id }) => id) }, patch: { type: 'object' }, confirm: { type: 'boolean' }, reason: { type: 'string' } }, required: ['section', 'patch', 'confirm', 'reason'] } },
  MCP_OPERATOR_PROMPT_PROPOSAL_TOOL,
  {
    name: 'operator_note',
    description: 'Add or resolve a durable workspace-scoped operator journal entry.',
    inputSchema: { type: 'object', properties: {
      operation: { type: 'string', enum: ['add', 'resolve'] }, id: { type: 'string' },
      kind: { type: 'string', enum: ['decision', 'question', 'in_progress', 'temporary_setting', 'lesson'] },
      text: { type: 'string' }, todo_id: { type: 'string' }, expires_at: { type: 'string' },
    }, required: ['operation'] },
  },
  {
    name: 'operator_propose',
    description: 'Operator: put a proposal about a TODO in front of the owner as an operator_proposal decision card. You can only create the card; the owner resolves it in the UI and the server then applies the typed action with a compare-and-swap on the todo revision. Actions: extend_scope (params.files optional subset of the open scope request), defer_todo (params.reason required, params.until optional ISO date), mark_ready_for_integration (changelog mark only). Plan approval, integration confirmation and policy changes are refused: use the plan_approval / integration cards. The same todo revision, action and params give one card.',
    inputSchema: { type: 'object', properties: {
      todo_id: { type: 'string' }, action: { type: 'string', enum: ['extend_scope', 'defer_todo', 'mark_ready_for_integration'] },
      params: { type: 'object' }, title: { type: 'string' }, summary: { type: 'string' },
    }, required: ['todo_id', 'action'] },
  },
  {
    name: 'operator_triage_propose',
    description: 'Operator: put a triage_proposal decision card about a TODO in front of the owner: 2-4 options, each with a package of allowlisted actions the server runs deterministically after the owner answers (you only create the card). Actions: append_note {text}, set_ready {note?}, defer_todo {reason, until?}, move_todo {parentId (empty = root)}, start_plan_review {reason?}, extend_scope {files?}, create_port_leaf {title?, note?} (new root leaf "port to current code", source = this todo), reject_stale_patch {reason?}, close_with_commit {commit?, reason?} / close_no_code {reason?} (only create the human-only integration card; must be last). Deletion, push/merge, data cutover/migration, security settings and secrets are refused. Risk comes from the server registry. At most triageDailyLimit (default 10) new cards per UTC day (TRIAGE_DAILY_LIMIT). The same todo revision and packages give one card.',
    inputSchema: { type: 'object', properties: {
      todo_id: { type: 'string' }, title: { type: 'string' }, summary: { type: 'string' },
      options: { type: 'array', minItems: 2, maxItems: 4, items: { type: 'object', properties: {
        id: { type: 'string' }, label: { type: 'string' }, effect: { type: 'string' },
        actions: { type: 'array', items: { type: 'object', properties: { action: { type: 'string' }, params: { type: 'object' } }, required: ['action'] } },
      }, required: ['label', 'effect', 'actions'] } },
      recommended: { type: 'string' }, why: { type: 'string' }, evidence: { type: 'array', items: { type: 'object' } },
    }, required: ['todo_id', 'options', 'recommended', 'why'] },
  },
  {
    name: 'operator_handoff',
    description: 'Start or heartbeat this operator session. Returns the active lease, open workspace notes, operator sessions and events since this session last visited. Pass takeover=true to explicitly replace another unexpired operator lease (emergency override of the internal operator); release=true hands this session\'s lease back so the internal operator resumes without waiting for the 90 s TTL.',
    inputSchema: { type: 'object', properties: { takeover: { type: 'boolean' }, release: { type: 'boolean', description: 'Release this session\'s lease instead of acquiring it (end of an emergency session). Never removes another operator\'s lease.' }, workspace: { type: 'string', description: 'Optional registered workspace folder to target instead of this client\'s own. Must be in the workspace registry; mutations need the operator lease on that workspace (call operator_handoff with the same workspace first).' }, notes_limit: { type: 'integer', minimum: 0, maximum: 500, description: `Max unresolved notes returned (default ${HANDOFF_DEFAULT_NOTES_LIMIT}, newest first). By default only notes from the last ${HANDOFF_NOTE_WINDOW_HOURS} h are listed; the rest is counted in notes_older_count.` }, events_limit: { type: 'integer', minimum: 0, maximum: 1000, description: `Max raw events since the last handoff (default ${HANDOFF_DEFAULT_EVENTS_LIMIT}, newest kept). Every event is still counted in event_groups ("17x integration").` }, since_last: { type: 'boolean', description: 'Only list notes written after this session\'s previous operator_handoff; the rest is counted in notes_unchanged_count. Default false. Expired notes are never listed (notes_expired_count).' }, include_all: { type: 'boolean', description: 'Legacy full payload: every unresolved note, every event since the last visit and every session. Can exceed 50k characters.' } } },
  },
  {
    name: 'operator_model_overrides',
    description: 'List, create or revoke audited model-pick overrides. Writes require if_match from list; TTL is bounded to 30 days.',
    inputSchema: { type: 'object', properties: {
      operation: { type: 'string', enum: ['list', 'create', 'revoke'] },
      if_match: { type: 'string' }, id: { type: 'string' },
      action: { type: 'string', enum: ['prefer', 'exclude', 'explicit-orchestrator'] },
      harness: { type: 'string' }, model: { type: 'string' }, role: { type: 'string' },
      scope: { type: 'string', enum: ['workspace', 'global'] },
      reason: { type: 'string' }, expires_at: { type: 'string' },
    }, required: ['operation'] },
  },
  {
    name: 'operator_model_profiles',
    description: 'Read or patch rotation and role score weights. Patches require if_match from get and use the Settings validator.',
    inputSchema: { type: 'object', properties: {
      operation: { type: 'string', enum: ['get', 'patch'] }, if_match: { type: 'string' },
      rotation: { type: 'object', properties: { band: { type: 'number' }, mode: { type: 'string' } } },
      weights: { type: 'object' },
      rolesDelta: { type: 'object', description: 'Role matcher changes. Requires confirm:true and reason.' },
      confirm: { type: 'boolean' }, reason: { type: 'string' },
    }, required: ['operation'] },
  },
  {
    name: 'operator_todo_reserve',
    description: 'Reserve a todo for the human operator so Watcher scheduling and recovery leave it alone. Requires the active operator lease; defaults to four hours, max 24 hours.',
    inputSchema: { type: 'object', properties: { todo_id: { type: 'string' }, hours: { type: 'number' }, reason: { type: 'string' } }, required: ['todo_id'] },
  },
  {
    name: 'operator_todo_release',
    description: 'Release a todo reserved by this operator client. Requires the active operator lease.',
    inputSchema: { type: 'object', properties: { todo_id: { type: 'string' } }, required: ['todo_id'] },
  },
  {
    name: 'operator_favorites',
    description: 'List or set Settings favorite model IDs for one harness and optionally one delegation role. A role-specific list replaces the harness default for that role. Set requires if_match.',
    inputSchema: { type: 'object', properties: {
      operation: { type: 'string', enum: ['list', 'set'] }, harness: { type: 'string' },
      role: { type: 'string' }, models: { type: 'array', items: { type: 'string' } }, if_match: { type: 'string' },
    }, required: ['operation'] },
  },
  {
    name: 'operator_model_stats',
    description: 'Read model candidate scores, in-band state, filters, penalties and 5h/7d plan pace for a role. No pick is persisted.',
    inputSchema: { type: 'object', properties: { role: { type: 'string' } }, required: ['role'] },
  },
  {
    name: 'unclassified_errors',
    description: 'Operator: unclassified provider error signatures (redacted message, counts, first/last seen, ack state) with the last chat that hit each one. last_context.same_workspace tells whether that chat ran in this workspace; paths are never returned. Read only; acknowledging stays in the UI.',
    inputSchema: { type: 'object', properties: {
      limit: { type: 'number', description: 'Default 20, max 100.' },
      since: { type: 'string', description: 'ISO time; only signatures last seen at or after it.' },
      include_acked: { type: 'boolean', description: 'Include acknowledged signatures (default false).' },
    } },
  },
  {
    name: 'operator_guide',
    description: 'Operator: the full playbook for steering Cretli over MCP (monitoring loop, restarts and resuming, integrating worktree leaves, known traps, building todo trees, load). Read it once at the start of an operator session. Read only.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'operator_delegation_show',
    description: 'Operator: read one delegation of this workspace by delegation_id (full id or prefix of at least 8 characters) or todo_id (its newest review delegation, other delegations listed briefly): role, executor, the verdict the reviewer wrote (raw_verdict) next to the verdict the server recorded on the todo (server_verdict, from todo.review), the report (paged with cursor) and parsed findings. Use it instead of delegation_show, which needs a calling chat. Read only; delegations of other workspaces are refused.',
    inputSchema: {
      type: 'object',
      properties: {
        delegation_id: { type: 'string', description: 'Full delegation id or a unique prefix (at least 8 characters).' },
        todo_id: { type: 'string', description: 'Todo id or prefix; selects its newest review delegation. Ignored when delegation_id is given.' },
        cursor: { type: 'string', description: 'next_cursor of a previous call; pages the report.' },
      },
    },
  },
  {
    name: 'operator_chat_status',
    description: 'Operator: run state of one chat in this workspace (busy, waiting for input, run id). Read only.',
    inputSchema: {
      type: 'object',
      properties: { chat: { type: 'string', description: 'Chat id (prefix ok) or title substring.' } },
      required: ['chat'],
    },
  },
  {
    name: 'operator_chat_wait',
    description: 'Operator: wait until a chat is idle (not busy) or the timeout passes, then return its run state. Max 55 s per call.',
    inputSchema: {
      type: 'object',
      properties: {
        chat: { type: 'string', description: 'Chat id (prefix ok) or title substring.' },
        timeout_ms: { type: 'number', description: `Default ${WAIT_DEFAULT_MS}, max ${WAIT_MAX_MS}.` },
      },
      required: ['chat'],
    },
  },
  {
    name: 'operator_chat_send',
    description: 'Operator: send a user message to a chat and start its run, like typing in the UI. A busy chat queues the message in its mailbox (status queued + message_id; delivered at its next delegation_wait or when the run ends) unless deliver is "start" (refuse with recipient_busy) or wait_idle_ms lets the call wait for it to go idle. Replay with the same idempotency_key never sends twice.',
    inputSchema: {
      type: 'object',
      properties: {
        chat: { type: 'string', description: 'Chat id (prefix ok) or title substring.' },
        text: { type: 'string' },
        idempotency_key: { type: 'string' },
        selected_skill_ids: { type: 'array', items: { type: 'string' }, maxItems: 32, description: 'Optional explicit skill IDs to activate for this message. Names inside the text never activate a skill.' },
        deliver: { type: 'string', enum: ['auto', 'queue', 'start'], description: 'auto (default): start now, queue when the chat is busy. queue: always go through the chat mailbox. start: never queue, refuse a busy chat with recipient_busy.' },
        wait_idle_ms: { type: 'number', description: `Wait up to this long (max ${WAIT_MAX_MS}) for a busy chat to go idle before sending. Default 0 (refuse at once).` },
      },
      required: ['chat', 'text', 'idempotency_key'],
    },
  },
  {
    name: 'operator_chat_stop',
    description: 'Operator: stop the current run of a chat (User Stop; no auto-resume).',
    inputSchema: {
      type: 'object',
      properties: { chat: { type: 'string', description: 'Chat id (prefix ok) or title substring.' } },
      required: ['chat'],
    },
  },
  {
    name: 'operator_plan_approve',
    description: 'Operator: approve a TODO plan on behalf of the user, like the Approve button in the Todo panel. Requires expected_updated_at from todo_show. Refused while the plan review round is pending or when the todo has no plan. The result lists the node\'s `idea` descendants (idea_descendants): an approved container whose children are all idea never starts. Pass ready_children: true to move those idea leaves to ready (also on an already approved plan).',
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string', description: `Full todo id or unique prefix (>= ${TODO_ID_MIN_PREFIX} chars).` },
        expected_updated_at: { type: 'string' },
        note: { type: 'string', description: 'Optional reason recorded in the todo changelog.' },
        ready_children: { type: 'boolean', description: 'Move the idea leaves under this todo to ready (normal todo write; deferred and other statuses are untouched).' },
      },
      required: ['todo_id', 'expected_updated_at'],
    },
  },
  {
    name: 'operator_scope_accept',
    description: 'Operator: accept the scope proposal a needs_rescope report left on a TODO (watcher_report scope_request, shown as the "## Scope request" body section). Appends the files to "## Leaf scope", drops the proposal, clears the leaf\'s blocked backoff and failure counters and re-opens a parked (idea) leaf as ready, so the next Watcher cycle resumes from the existing worktree diff (fix round). files (optional) accepts only a subset; the rest stays proposed. The Watcher does not retry a leaf while its proposal is open.',
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string', description: `Full todo id or unique prefix (>= ${TODO_ID_MIN_PREFIX} chars).` },
        files: { type: 'array', items: { type: 'string' }, description: 'Optional subset of the proposed files; default all.' },
        expected_updated_at: { type: 'string', description: 'Optional CAS token from todo_show.' },
      },
      required: ['todo_id'],
    },
  },
  {
    name: 'operator_plan_review_start',
    description: 'Operator: start the plan review loop for a TODO, like "Plan review" in the Todo panel. Creates a fresh read-only [Todo plan] coordinator chat in the project folder, opens its plan-reviewer session and sends it the server-built refine prompt; the coordinator then picks and starts the reviewers (for example Claude + Codex) and records their verdicts. Use this instead of reviewer_session / delegation_start, which need a calling chat that an external client does not have. Follow the coordinator with operator_chat_status / operator_chat_wait; approving stays a separate step (operator_plan_approve, after the reviewers pass). Every call creates a new chat; a retry with the same idempotency_key returns the first result.',
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string', description: `Full todo id or unique prefix (>= ${TODO_ID_MIN_PREFIX} chars). The todo must already have a draft plan.` },
        harness: { type: 'string', description: 'Harness for the coordinator chat (for example claude or codex).' },
        model: { type: 'string', description: 'Model for the coordinator chat. Omitted or auto selects the harness default (the Cursor default for sdk); the result reports the stored model.' },
        cooperation_mode: { type: 'string', description: 'Optional plan-reviewer cooperation mode, as in the Todo panel.' },
        idempotency_key: { type: 'string', description: 'Stable key for this start request.' },
      },
      required: ['todo_id', 'harness', 'idempotency_key'],
    },
  },
  {
    name: 'operator_todo_integrated',
    description: 'Operator attestation: the task changes are integrated in commit (full or abbreviated SHA) on the workspace current local branch. Verifies git branch --contains, derives task/tree evidence, and sets done atomically. Supports squash and commits shared by several leaves. Tree descendants must already be done. action no_code (with reason, no commit) instead records that a done todo has no code changes. repo_folder verifies the commit in another Git repository of the workspace; proofs[] (max 8 { repo_folder, commit }) attests work spanning several repositories, all verified or nothing written. Bulk: todo_ids (max 50) applies the same commit, proofs or reason to each id independently and returns per-id results. Requires the operator lease. Never commits or merges.',
    inputSchema: { type: 'object', properties: {
      todo_id: { type: 'string' },
      todo_ids: { type: 'array', items: { type: 'string' }, maxItems: OPERATOR_INTEGRATED_BULK_MAX, description: 'Bulk form instead of todo_id: ids or prefixes, each settled on its own (CAS on the revision read for it).' },
      action: { type: 'string', enum: ['confirm', 'no_code'], description: 'confirm (default, needs commit) or no_code (needs reason).' },
      commit: { type: 'string', description: 'confirm: integration commit SHA on the workspace branch.' },
      repo_folder: { type: 'string', description: 'confirm: Git repository of the workspace the commit is verified in (absolute path or .code-workspace folder name). Default: the todo storage folder. Paths outside the workspace are refused.' },
      proofs: {
        type: 'array',
        maxItems: TODO_INTEGRATION_MAX_REPO_PROOFS,
        description: 'confirm, instead of commit: one { repo_folder, commit } per repository for work spanning several repositories of the workspace; all must verify or nothing is written.',
        items: { type: 'object', properties: { repo_folder: { type: 'string' }, commit: { type: 'string' } }, required: ['repo_folder', 'commit'] },
      },
      reason: { type: 'string', description: 'no_code: why the todo has no code changes.' },
    } },
  },
  {
    name: 'operator_integrate_tree',
    description: 'Operator: integrate a finished todo subtree with one agent chat, like "Integrate subtree with agent" in the Todo panel. The server queues the eligible leaves under todo_id in tree order (smart merge for live worktree results, verify for finished todos without one; already integrated leaves are left out), takes the workspace integration lock, creates the [Integrate] chat and starts it. The agent merges and confirms entry by entry; nothing is pushed. Follow it with operator_integrate_status or operator_chat_wait. A retry with the same idempotency_key returns the first result.',
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string', description: `Subtree root: full todo id or unique prefix (>= ${TODO_ID_MIN_PREFIX} chars).` },
        harness: { type: 'string', description: 'Harness for the integration chat (for example claude or codex).' },
        model: { type: 'string', description: 'Model for the integration chat. Omitted or auto selects the harness default.' },
        idempotency_key: { type: 'string', description: 'Stable key for this start request.' },
      },
      required: ['todo_id', 'harness', 'idempotency_key'],
    },
  },
  {
    name: 'operator_integrate_status',
    description: 'Operator: bulk integration batches of this workspace with per-entry state (queued, running, awaiting_confirmation, merged, verified, failed, skipped, cancelled) and the current integration lock. Pass batch_id for one batch. Read only.',
    inputSchema: {
      type: 'object',
      properties: { batch_id: { type: 'string', description: 'Optional batch id from operator_integrate_tree.' } },
    },
  },
  {
    name: 'operator_watcher_status',
    description: 'Operator: compact Workspace Watcher state for this workspace — mode, pause/stop, backoff, failure counts, active cycles, the last decisions, a compact host summary (load, memory, disks, host-admission verdict) and the harness allow-list with the enabled+ready harnesses it excludes. Read only. Pass `workspace` to read any registered workspace; `include_host_history: true` for the full host sample.',
    inputSchema: { type: 'object', properties: {
      workspace: { type: 'string', description: 'Optional registered workspace folder to target instead of this client\'s own. Must be in the workspace registry; mutations need the operator lease on that workspace (call operator_handoff with the same workspace first).' },
      include_host_history: { type: 'boolean', description: 'Return the full host_resources sample (history[] and serverMetrics) instead of the compact host summary.' },
    } },
  },
  {
    name: 'operator_watcher_reset',
    description: 'Operator: clear the Workspace Watcher failure counts, backoff timer and per-todo blocked backoff (only when `all_blocked: true` is passed, or only for `todo_ids`; without either flag per-todo blocked backoff is left untouched), like "Clear backoff" in Settings → Workspace Watcher. Clear a todo\'s blocked backoff only after its cause is fixed. Does not change mode, policy, pause or stop reason. Requires confirm: true.',
    inputSchema: {
      type: 'object',
      properties: {
        confirm: { type: 'boolean', description: 'Must be true.' },
        todo_ids: { type: 'array', items: { type: 'string' }, description: `Optional: clear the blocked backoff of these todos only (full ids or unique prefixes >= ${TODO_ID_MIN_PREFIX} chars). Without it (and without all_blocked) blocked backoff is left untouched.` },
        all_blocked: { type: 'boolean', description: "Clear every todo's blocked backoff. Cannot be combined with `todo_ids`." },
        reason: { type: 'string', description: 'Why the reset is needed (logged by the /mcp audit with the call).' },
      },
      required: ['confirm'],
    },
  },
  {
    name: 'operator_watcher_pause',
    description: 'Operator: pause or resume the Workspace Watcher, like the pause switch in Settings → Workspace Watcher. A paused watcher starts no new cycles; running cycles continue and failures, backoff and the active cycles are kept. Requires confirm: true.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Optional registered workspace folder to target instead of this client\'s own. Must be in the workspace registry; mutations need the operator lease on that workspace (call operator_handoff with the same workspace first).' },
        paused: { type: 'boolean', description: 'true pauses, false resumes.' },
        confirm: { type: 'boolean', description: 'Must be true.' },
        reason: { type: 'string', description: 'Why (logged by the /mcp audit with the call).' },
      },
      required: ['paused', 'confirm'],
    },
  },
  {
    name: 'operator_watcher_clear_stop',
    description: 'Operator: clear the Workspace Watcher stopReason, like "Clear stop" in Settings → Workspace Watcher. A loop-guard stop (loop_no_eligible_work, loop_same_findings) also resets failures, backoff and the todos the loop guard parked; any other stop (e.g. integration_materialization_mismatch) only loses stopReason, so fix its cause first or the Watcher stops again. Requires the operator lease and confirm: true.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Optional registered workspace folder to target instead of this client\'s own. Must be in the workspace registry; mutations need the operator lease on that workspace (call operator_handoff with the same workspace first).' },
        confirm: { type: 'boolean', description: 'Must be true.' },
        reason: { type: 'string', description: 'Why the stop can be cleared (logged by the /mcp audit with the call).' },
      },
      required: ['confirm'],
    },
  },
  {
    name: 'operator_watcher_limits',
    description: 'Operator: read or change Workspace Watcher throughput limits: maxParallel (1-12), maxParallelCeiling (5-12; default 5), maxParallelWorktree/maxParallelProject (0-12, 0 = inherit maxParallel), maxCyclesPerDay, maxConsecutiveFailures, maxSameFindings, cooldownMs, backoffBaseMs and backoffCapMs. Values above five require increasing maxParallelCeiling and are gated by host resources. Without limits it only returns current values. Other policy fields: operator_watcher_policy; mode: operator_watcher_mode. Changes require the operator lease and confirm: true; running cycles are not interrupted.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Optional registered workspace folder to target instead of this client\'s own. Must be in the workspace registry; mutations need the operator lease on that workspace (call operator_handoff with the same workspace first).' },
        limits: {
          type: 'object',
          description: 'Partial patch of the limits above; unknown keys and out-of-range or non-integer values are refused.',
          additionalProperties: { type: 'integer' },
        },
        confirm: { type: 'boolean', description: 'Must be true when `limits` is given.' },
        reason: { type: 'string', description: 'Why (logged by the /mcp audit with the call).' },
      },
    },
  },
  {
    name: 'operator_watcher_policy',
    description: `Operator: read or patch the whole Workspace Watcher policy (what Settings → Workspace Watcher edits). Fields: ${Object.keys(OPERATOR_WATCHER_POLICY_FIELDS).join(', ')}, worktree.{${Object.keys(OPERATOR_WATCHER_WORKTREE_FIELDS).join(',')}}. Nested objects (phases, quietHours {start,end HH:MM}, orchestrator {harness,model}, proactivePlanning, triage) are merged. Sensitive fields (${Object.entries(OPERATOR_WATCHER_POLICY_FIELDS).filter(([, spec]) => spec.sensitive).map(([key]) => key).join(', ')}, every worktree.*, every worktreeCleanup.*) additionally require a non-empty reason. worktreeCleanup.{${OPERATOR_WORKTREE_CLEANUP_FIELDS.join(',')}} configures the worktree janitor of Settings → Execution (mode apply|dry-run|off, intervalMinutes 5-1440, maxRemovals 1-200). Values are validated by the same Settings validators; the result shows changed/before/after. Without patch it only reads. Needs the operator lease and confirm: true. Mode, enabled and stop reason: operator_watcher_mode.`,
    inputSchema: { type: 'object', properties: {
      workspace: { type: 'string', description: 'Optional registered workspace folder to target instead of this client\'s own (mutations need the operator lease on it).' },
      patch: { type: 'object' }, confirm: { type: 'boolean' }, reason: { type: 'string' },
    } },
  },
  {
    name: 'operator_watcher_mode',
    description: 'Operator: switch the Workspace Watcher mode like Settings → Workspace Watcher: off (no ticks, no agents), observe (decisions and notifications only, no agents) or autopilot (starts orchestrator cycles up to maxParallel). Also sets enabled, or stop_reason: a non-empty value stops the Watcher, "" clears the stop with the same semantics as operator_watcher_clear_stop. Running cycles are never interrupted. Needs the operator lease, confirm: true and a reason; returns before/after.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Optional registered workspace folder to target instead of this client\'s own (mutations need the operator lease on it).' },
        mode: { type: 'string', enum: ['off', 'observe', 'autopilot'] },
        enabled: { type: 'boolean' },
        stop_reason: { type: 'string', description: 'Non-empty stops the Watcher with this reason; "" clears the stop.' },
        confirm: { type: 'boolean', description: 'Must be true.' },
        reason: { type: 'string', description: 'Why (required; recorded in the operator journal).' },
      },
      required: ['confirm', 'reason'],
    },
  },
  {
    name: 'operator_restart',
    description: 'Operator: restart the Cretli server (supervised restart). mode "drain" (default) refuses while delegations are active or a chat waits for the user to answer a question - pause the Watcher and wait for zero active cycles first. mode "fast" pauses every Watcher, steers running Claude/Codex agents ("finish the step, leave a note"), waits the grace window (restartGraceMs, default 75 s), then restarts; runs still busy are interrupted and unfinished agents continue from their note after boot. Returns immediately (202-style); poll operator_server_status for a new pid/uptime. Requires confirm: true.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['drain', 'fast'], description: 'drain (default) or fast.' },
        confirm: { type: 'boolean', description: 'Must be true.' },
        reason: { type: 'string', description: 'Why (logged by the /mcp audit with the call).' },
      },
      required: ['confirm'],
    },
  },
  {
    name: 'operator_server_status',
    description: 'Operator: read-only server readiness probe. Returns pid, uptime and start time of the serving process plus rolling 1/5/15 min metrics (event-loop delay p50/p99/max, ELU, GC, alloc rate, heapUsed), so a client can tell a fresh restart (small uptime) from a long-running server. Restart: see operator_restart.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'operator_scout_enable',
    description: 'Operator: enable or disable Workspace Watcher scouts for this workspace. Requires an active operator lease and confirm: true.',
    inputSchema: { type: 'object', properties: { enabled: { type: 'boolean' }, confirm: { type: 'boolean' }, reason: { type: 'string' } }, required: ['enabled', 'confirm'] },
  },
  {
    name: 'operator_worktree_refresh',
    description: 'Operator: refresh or release the stale or dirty worktree of a TODO (playbook §10.4) when its retained diff cannot be integrated (rejected patch, base far behind HEAD, an `unresolved_checkpoint` refusal, a cleaned record that refuses new starts). With archive (default true) it first saves the carry patch under data/worktree-results/_carry/ and tags the branch refs/tags/archive/<todo-id>-stale-<date>; then it releases the record, removes the worktree directory (forced: the work is archived) and deletes the branch, so the next cycle creates a fresh worktree from HEAD. Does not change the todo status: set the leaf ready afterwards. Refused while a live agent or an active Watcher cycle holds the todo. Requires the operator lease, confirm: true and a reason.',
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string', description: `Full todo id or unique prefix (>= ${TODO_ID_MIN_PREFIX} chars) whose worktree record is refreshed.` },
        archive: { type: 'boolean', description: 'Save the carry patch and the archive tag first (default true). false discards the work.' },
        confirm: { type: 'boolean', description: 'Must be true: the worktree directory and branch are removed.' },
        reason: { type: 'string', description: 'Why (required; recorded in the operator journal and the todo changelog).' },
      },
      required: ['todo_id', 'confirm', 'reason'],
    },
  },
  {
    name: 'operator_watcher_release_unknown',
    description: 'Operator: release a `doing` todo whose executor liveness is unknown (for example a cycle killed by a server restart) back to ready, like "Release to ready" on the Todo card. Uses the same guarded path (integration/worktree guards still apply). Requires expected_updated_at and confirm: true.',
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string', description: `Full todo id or unique prefix (>= ${TODO_ID_MIN_PREFIX} chars).` },
        expected_updated_at: { type: 'string' },
        confirm: { type: 'boolean', description: 'Must be true: you accept abandoning the unknown run.' },
        message: { type: 'string', description: 'Why the release is safe (recorded with the release).' },
      },
      required: ['todo_id', 'expected_updated_at', 'confirm'],
    },
  },
]);

/** First result of each operator_plan_review_start, keyed by client id + idempotency key (process lifetime). */
const planReviewStarts = new Map();
/** First result of each operator_integrate_tree, keyed by client id + idempotency key (process lifetime). */
const integrateTreeStarts = new Map();

/**
 * Compact batch view for operator tools (no prompts, no secrets).
 *
 * @param {Record<string, any> | null} batch
 */
function describeBatch(batch) {
  if (!batch) return null;
  return {
    batch_id: text(batch.id),
    status: text(batch.status),
    paused_reason: text(batch.pausedReason),
    chat_id: text(batch.chatId),
    created_at: text(batch.createdAt),
    entries: (Array.isArray(batch.entries) ? batch.entries : []).map((/** @type {any} */ entry) => ({
      todo_id: text(entry.todoId),
      target_id: text(entry.targetId),
      title: text(entry.title),
      mode: text(entry.mode),
      state: text(entry.state),
      reason: text(entry.reason),
    })),
    skipped: Array.isArray(batch.skipped) ? batch.skipped : [],
  };
}

const OPERATOR_TOOL_NAMES = new Set(EXTERNAL_OPERATOR_TOOLS.map((tool) => tool.name));

/** @param {string} name */
export function isExternalOperatorTool(name) {
  return OPERATOR_TOOL_NAMES.has(name);
}

/**
 * Canonical form for workspace equivalence: resolved, symlinks followed when the path
 * exists, trailing separators trimmed. Empty for an empty input.
 *
 * @param {unknown} value
 */
function canonicalPath(value) {
  const raw = text(value);
  if (!raw) return '';
  let resolved = path.resolve(raw);
  try { resolved = fs.realpathSync(resolved); } catch { /* path may no longer exist */ }
  return resolved.length > 1 ? resolved.replace(/[\\/]+$/, '') : resolved;
}

class OperatorToolError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** @param {unknown} value */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function requireIfMatch(value) {
  const etag = text(value);
  if (!etag) throw new OperatorToolError('VALIDATION_ERROR', 'if_match is required; read the current etag first');
  return etag;
}

function checkedWrite(result) {
  if (!result.ok) throw new OperatorToolError(result.conflict ? 'CONFLICT' : (result.code || 'VALIDATION_ERROR'), `${result.error}; current etag: ${result.etag}`);
  return result;
}

function favoritesEtag(settings) {
  return createHash('sha256').update(JSON.stringify(settings)).digest('hex');
}

/**
 * @param {import('./mcp-external-clients.js').ExternalMcpClientInfo} client
 * @param {unknown} ref
 * @returns {Promise<OperatorChat>}
 */
async function resolveChat(client, ref) {
  const value = text(ref);
  if (!value) throw new OperatorToolError('VALIDATION_ERROR', 'chat is required');
  /** @type {OperatorChat[]} */
  const chats = (await loadChatsAsync()).filter((chat) => isChatInWorkspace(chat, client.workspaceFolder));
  const exact = chats.find((chat) => chat.id === value);
  if (exact) return exact;
  const found = findChatByRef(chats, value);
  if ('chat' in found) return /** @type {OperatorChat} */ (found.chat);
  const matches = /** @type {OperatorChat[]} */ (found.matches);
  if (matches.length === 0) throw new OperatorToolError('NOT_FOUND', `Chat not found in this workspace: ${value}`);
  if (matches.length > 1) {
    const ids = matches.slice(0, 5).map((chat) => chat.id.slice(0, 8)).join(', ');
    throw new OperatorToolError('AMBIGUOUS', `Chat reference matches ${matches.length} chats (${ids}); pass a longer id`);
  }
  return matches[0];
}

/**
 * @param {string} workspaceFolder
 */
/**
 * Leaves whose latest reviewer-pair journal event is `reviewer_pair_unsatisfiable`
 * (a later `reviewer_pair_satisfiable` clears the alert).
 *
 * @param {string} workspaceFolder
 * @returns {{ leaf_id: string, missing: string, since: string }[]}
 */
function readReviewerPairAlerts(workspaceFolder) {
  try {
    const latest = readLatestOperatorEventsByLeaf(workspaceFolder, ['reviewer_pair_unsatisfiable', 'reviewer_pair_satisfiable'], { dataDir: dataDir() });
    return [...latest.values()]
      .filter((event) => event.kind === 'reviewer_pair_unsatisfiable')
      .map((event) => ({
        leaf_id: event.leafId,
        missing: /, missing (.*)$/.exec(event.summary)?.[1] || '',
        since: event.createdAt,
      }));
  } catch {
    return [];
  }
}

const HANDOFF_DEFAULT_SESSIONS_LIMIT = 10;
const HANDOFF_TEXT_CAP = 400;

/** @param {unknown} value @param {number} fallback @param {number} max */
function handoffLimit(value, fallback, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : fallback;
}

/** @param {unknown} value */
function clipHandoffText(value) {
  const s = String(value ?? '');
  return s.length > HANDOFF_TEXT_CAP ? `${s.slice(0, HANDOFF_TEXT_CAP)}…` : s;
}

/**
 * Shrink the journal handoff to an MCP-sized answer. Unresolved notes older
 * than 48 h are only counted, raw events are capped (newest kept) and every
 * event is still summarised in `event_groups`. Expired notes are only counted
 * (`notes_expired_count`); `since_last: true` lists only notes newer than the
 * session's previous handoff (`result.since`) and counts the rest in
 * `notes_unchanged_count`. `include_all: true` returns the legacy full payload.
 *
 * @param {Record<string, any>} result operatorHandoff() result
 * @param {Record<string, any>} args tool arguments
 * @param {number} nowMs
 */
export function compactOperatorHandoff(result, args = {}, nowMs = Date.now()) {
  const notes = Array.isArray(result.notes) ? result.notes : [];
  const events = Array.isArray(result.events) ? result.events : [];
  const sessions = Array.isArray(result.sessions) ? result.sessions : [];
  const groups = new Map();
  for (const event of events) {
    const kind = String(event?.kind || '');
    const group = groups.get(kind) || { kind, count: 0, first_at: event?.createdAt || '', last_at: '', last_summary: '' };
    group.count += 1;
    group.last_at = event?.createdAt || group.last_at;
    group.last_summary = clipHandoffText(event?.summary);
    groups.set(kind, group);
  }
  const event_groups = [...groups.values()].sort((a, b) => b.count - a.count).map((g) => ({ ...g, label: `${g.count}× ${g.kind}` }));
  if (args.include_all === true) return { ...result, compact: false, event_groups };
  // Expired notes (past expires_at) are never listed, only counted.
  const live = notes.filter((note) => { const at = Date.parse(String(note?.expiresAt || '')); return !Number.isFinite(at) || at > nowMs; });
  const notesExpired = notes.length - live.length;
  // since_last: only notes written after this session's previous handoff. Journal
  // notes are immutable (resolving one removes it from the list), so createdAt is
  // the change time. Without a previous handoff every live note is new.
  const sinceMs = args.since_last === true ? Date.parse(String(result.since || '')) : NaN;
  const changed = Number.isFinite(sinceMs)
    ? live.filter((note) => { const at = Date.parse(String(note?.createdAt || '')); return !Number.isFinite(at) || at > sinceMs; })
    : live;
  const cutoff = nowMs - HANDOFF_NOTE_WINDOW_HOURS * 3_600_000;
  const recent = changed.filter((note) => { const at = Date.parse(String(note?.createdAt || '')); return !Number.isFinite(at) || at >= cutoff; });
  const notesLimit = handoffLimit(args.notes_limit, HANDOFF_DEFAULT_NOTES_LIMIT, 500);
  const eventsLimit = handoffLimit(args.events_limit, HANDOFF_DEFAULT_EVENTS_LIMIT, 1000);
  const shownNotes = recent.slice(0, notesLimit).map((note) => ({ ...note, text: clipHandoffText(note.text) }));
  const shownEvents = (eventsLimit === 0 ? [] : events.slice(-eventsLimit)).map((event) => ({ ...event, summary: clipHandoffText(event.summary) }));
  return {
    ...result,
    compact: true,
    notes: shownNotes,
    notes_total: live.length,
    notes_older_count: changed.length - recent.length,
    notes_omitted: recent.length - shownNotes.length,
    notes_expired_count: notesExpired,
    ...(args.since_last === true ? { since_last: true, notes_unchanged_count: live.length - changed.length } : {}),
    events: shownEvents,
    events_total: events.length,
    events_omitted: events.length - shownEvents.length,
    event_groups,
    sessions: sessions.slice(0, HANDOFF_DEFAULT_SESSIONS_LIMIT),
    sessions_total: sessions.length,
  };
}

/**
 * Read-only operator diagnostics, including leaves absent from recovery classification.
 * @param {Record<string, any>} view
 * @param {Record<string, any>[]} items
 * @param {number} [now]
 * @param {unknown} [staleDoingHours]
 */
export function describeWatcherTodoAttention(view, items, now = Date.now(), staleDoingHours = 24) {
  const states = Array.isArray(view?.snapshot?.doingStates) ? view.snapshot.doingStates : [];
  const stale = findWorkspaceWatcherStaleDoing({ items, now, staleDoingHours,
    doingStates: states, cycles: view?.watcher?.activeCycles || [] });
  const byId = new Map(states.map((row) => [row.todoId, row]));
  for (const row of stale) byId.set(row.todoId, row);
  const policy = view?.watcher?.policy && typeof view.watcher.policy === 'object' ? view.watcher.policy : null;
  const parentIds = new Set(items.map((item) => readTodoParentId(item)).filter(Boolean));
  return {
    ready_blocked_by_gate: items.filter((item) => readTodoExecutionState(items, item, policy) === 'waiting_plan').length,
    stale_doing: stale.length,
    // Leaves whose result awaits integration (`integration.state = ready`, in
    // `doing` or already `done`) although no code review was ever recorded:
    // an orchestrator that edited the code itself must not look like a
    // reviewed `integration_ready` result to the operator.
    review_missing: items
      .filter((item) => item?.id && !parentIds.has(item.id) && isTodoAwaitingIntegration(item)
        && ['none', 'unknown'].includes(todoReviewStateForSubject(item, 'code')))
      .map((item) => ({ todo_id: item.id, status: item.status || '', title: String(item.title || '').slice(0, 120),
        review_state: todoReviewStateForSubject(item, 'code'),
        suggested_action: 'Get an independent code review before integrating; do not integrate an unreviewed change.',
      })),
    doing_attention: [...byId.values()]
      .filter((row) => ['unknown', 'recoverable', 'user_action'].includes(String(row?.state || '')))
      .map((row) => ({ todo_id: row.todoId || '', state: row.state || '', reason: row.reason || '',
        source: row.source || '', chat_id: row.chatId || '', revision: row.revision || '',
        ...(row.suggestedAction ? { suggested_action: row.suggestedAction } : {}),
      })),
  };
}

/**
 * Deterministic triage queue (docs/workspace-watcher.md "Triage queue"). Read
 * path only: it refreshes the persisted queue but never starts an agent, and a
 * failure degrades to an empty queue instead of failing the status call.
 *
 * @param {string} workspaceFolder
 * @param {Record<string, any>[]} items
 */
async function describeTriageQueue(workspaceFolder, items) {
  try {
    const records = listWorktreeRecords({ dataDir: dataDir() })
      .filter((record) => workspaceIndexKey(record?.workspaceFolder) === workspaceIndexKey(workspaceFolder));
    const queue = await refreshTriageQueue(workspaceFolder, { dataDir: dataDir(), items, worktreeRecords: records });
    const now = Date.now();
    return queue.entries.map((entry) => ({
      todo_id: entry.todoId,
      signal: entry.signal,
      revision: entry.revision,
      since: entry.since,
      first_seen_at: entry.firstSeenAt,
      age_hours: Math.max(0, Math.round((now - (Date.parse(entry.since) || Date.parse(entry.firstSeenAt) || now)) / 360_000) / 10),
      evidence: entry.evidence,
    }));
  } catch {
    return [];
  }
}

/**
 * One-screen host summary for operator_watcher_status: current load, memory,
 * disks and the host-admission verdict the scheduler applies to the next start
 * (only gated above maxParallel 5). The full sample with history[] and
 * serverMetrics is opt-in (`include_host_history: true`).
 *
 * @param {Record<string, any> | null | undefined} host
 * @param {{ maxParallel: number, activeCount: number, worktreeDir?: string }} input
 */
export function summarizeOperatorHostResources(host, input) {
  if (!host || typeof host !== 'object') return null;
  const gate = evaluateWorkspaceWatcherHostResources({
    maxParallel: input.maxParallel,
    activeCount: input.activeCount,
    hostResources: host,
    worktreeDir: input.worktreeDir,
  });
  const mb = (/** @type {unknown} */ bytes) => (Number.isFinite(Number(bytes)) ? Math.round(Number(bytes) / 1024 ** 2) : null);
  return {
    load_avg: Array.isArray(host.loadAvg) ? host.loadAvg : [],
    load_per_cpu: Array.isArray(host.loadPerCpu) ? host.loadPerCpu : [],
    cpus: Number(host.cpus) || null,
    memory_mb: { total: mb(host.memory?.totalBytes), available: mb(host.memory?.availableBytes) },
    worktree_disk: { path: host.worktreeDisk?.configuredPath || host.worktreeDisk?.path || '', free_mb: host.worktreeDisk?.freeMb ?? null },
    data_disk: host.dataDisk && typeof host.dataDisk === 'object'
      ? { path: host.dataDisk.path || '', free_mb: host.dataDisk.freeMb ?? null }
      : null,
    worktree_count: host.worktreeCount ?? null,
    sampled_at: host.sampledAt ? new Date(Number(host.sampledAt)).toISOString() : '',
    verdict: {
      next_start_allowed: gate.allowed,
      reason: gate.reason,
      max_parallel: input.maxParallel,
      active_count: input.activeCount,
      // The host gate only applies above five; at or below it never blocks.
      gated: input.maxParallel > 5,
    },
  };
}

/**
 * Enabled + ready harnesses that a non-empty policy.allowedHarnesses keeps out
 * of every Watcher cycle (orchestrator pick, model_pick and delegation guard).
 *
 * @param {string[]} allowed
 */
async function describeWatcherHarnessAllowlist(allowed) {
  if (allowed.length === 0) return { allowed_harnesses: [], excluded_harnesses: [] };
  let excluded = [];
  try {
    excluded = listHarnessesOutsideAllowlist(await listHarnessCatalog(), allowed);
  } catch {
    excluded = [];
  }
  return {
    allowed_harnesses: allowed,
    excluded_harnesses: excluded.map((harness) => ({ harness, reason: 'not_in_allowed_harnesses' })),
  };
}

/**
 * @param {string} workspaceFolder
 * @param {{ includeHostHistory?: boolean }} [options]
 */
async function describeWatcher(workspaceFolder, options = {}) {
  const view = /** @type {any} */ (await getWorkspaceWatcherView({ dataDir: dataDir(), workspaceFolder }));
  const watcher = view?.watcher || {};
  const items = Array.isArray(view?.snapshot?.items)
    ? view.snapshot.items : (await listTodos(dataDir(), workspaceFolder)).items || [];
  const attention = describeWatcherTodoAttention(view, items, Date.now(), process.env.CRETLI_STALE_DOING_HOURS);
  const decisions = Array.isArray(watcher.decisions) ? watcher.decisions
    : Array.isArray(view?.decisions) ? view.decisions : [];
  const activeCycles = Array.isArray(watcher.activeCycles) ? watcher.activeCycles : [];
  const allowedHarnesses = Array.isArray(watcher.policy?.allowedHarnesses)
    ? watcher.policy.allowedHarnesses.map((h) => String(h ?? '').trim()).filter(Boolean)
    : [];
  return {
    host_resources: options.includeHostHistory === true
      ? view?.host_resources ?? null
      : summarizeOperatorHostResources(view?.host_resources, {
        maxParallel: Math.max(1, Number(watcher.policy?.maxParallel) || 1),
        activeCount: (Number(view?.snapshot?.activeAgentCount) || 0) + activeCycles.length,
        worktreeDir: watcher.policy?.worktree?.root,
      }),
    harness_allowlist: await describeWatcherHarnessAllowlist(allowedHarnesses),
    mode: watcher.mode || '',
    paused: watcher.paused === true,
    stop_reason: watcher.stopReason || '',
    backoff_until: watcher.backoffUntil || '',
    failures: watcher.failures && typeof watcher.failures === 'object' ? /** @type {any} */ (watcher.failures) : {},
    // Per-todo backoff after blocked cycles: a ready todo listed here is skipped until `until`.
    blocked_backoff: watcher.blockedBackoff && typeof watcher.blockedBackoff === 'object'
      ? /** @type {Record<string, { count?: number, until?: string }>} */ (watcher.blockedBackoff) : {},
    // Last blocked close or preflight with a same-cause counter; null when none.
    last_blocked: watcher.lastBlocked && typeof watcher.lastBlocked === 'object' && watcher.lastBlocked.todoId
      ? {
        reason_code: watcher.lastBlocked.reasonCode || 'unspecified',
        count: Number(watcher.lastBlocked.count) || 0,
        todo_id: watcher.lastBlocked.todoId,
        at: watcher.lastBlocked.at || '',
      }
      : null,
    active_cycles: (Array.isArray(watcher.activeCycles) ? watcher.activeCycles : []).map((cycle) => ({
      cycle_id: cycle?.cycleId || '',
      chat_id: cycle?.chatId || '',
      todo_ids: Array.isArray(cycle?.todoIds) ? cycle.todoIds : [],
      started_at: cycle?.startedAt || '',
    })),
    ready_todo_count: Number(view?.snapshot?.readyTodoCount) || 0,
    reviewer_pair_alerts: readReviewerPairAlerts(workspaceFolder),
    limits: Object.fromEntries(Object.keys(OPERATOR_WATCHER_LIMITS).map((key) => [key, watcher.policy?.[key] ?? null])),
    ...attention,
    triage_queue: await describeTriageQueue(workspaceFolder, items),
    last_decisions: decisions.slice(-8).map((row) => ({
      at: row?.at || '',
      kind: row?.kind || row?.decision || '',
      reason: String(row?.reason || '').slice(0, 160),
      todo_id: row?.todoId || '',
      next_todo_id: row?.nextTodoId || '',
      // Candidates the Watcher passed over because they wait for a human.
      skipped_todo_ids: (Array.isArray(row?.rejections) ? row.rejections : [])
        .filter((entry) => entry?.filter === 'awaiting_plan_approval')
        .map((entry) => String(entry.id || '')),
    })),
  };
}

/** @param {OperatorChat} chat */
function describeRun(chat) {
  const state = getChatRunStateForChat(chat);
  return {
    chat_id: chat.id,
    title: chat.title || '',
    harness: getChatAgentTransport(chat),
    busy: state?.busy === true,
    waiting_for_input: state?.waitingForInput === true,
    run_id: state?.runId || '',
    state_known: Boolean(state),
  };
}

/**
 * @param {string} workspaceFolder
 * @param {string} ref
 * @returns {Promise<OperatorTodo>}
 */
async function resolveTodo(workspaceFolder, ref) {
  const value = text(ref);
  if (value.length < TODO_ID_MIN_PREFIX) {
    throw new OperatorToolError('VALIDATION_ERROR', `todo_id needs at least ${TODO_ID_MIN_PREFIX} characters`);
  }
  const { item: found, matches } = await getTodoRepository(dataDir()).resolveItem(workspaceFolder, value);
  if (found) return /** @type {OperatorTodo} */ ({ ...found });
  if (matches.length === 0) throw new OperatorToolError('NOT_FOUND', `Todo not found in this workspace: ${value}`);
  throw new OperatorToolError('AMBIGUOUS', `Todo id prefix is ambiguous: ${value}`);
}

/**
 * The `idea` descendants of an approved plan node. An approved container whose
 * children are all `idea` never starts (todo_next_ready skips idea leaves), so
 * the approval reports them and, with `readyChildren`, moves the idea LEAVES
 * to `ready` through the normal todo write (containers follow their children;
 * deferred and other statuses are left alone). One leaf failing its write is
 * reported and does not undo the approval or the other leaves.
 *
 * @param {import('./mcp-external-clients.js').ExternalMcpClientInfo} client
 * @param {string} rootId
 * @param {{ readyChildren: boolean, now: () => number }} options
 * @returns {Promise<{ idea_descendants: { todo_id: string, title: string, leaf: boolean }[], readied_children?: string[], ready_children_skipped?: { todo_id: string, reason: string }[], warning?: string }>}
 */
async function openApprovedPlanChildren(client, rootId, options) {
  // Walk the subtree through the repository's light rows (tree order) instead
  // of loading the whole todo document.
  const repo = getTodoRepository(dataDir());
  /** @type {Record<string, any>[]} */
  const descendants = [];
  const queue = [rootId];
  while (queue.length) {
    const parentId = /** @type {string} */ (queue.shift());
    let cursor;
    do {
      const page = await repo.listChildren(client.workspaceFolder, parentId, { cursor, limit: 200 });
      for (const row of page.rows) {
        descendants.push(row);
        if (Number(row.childCount) > 0) queue.push(String(row.id));
      }
      cursor = page.nextCursor || undefined;
    } while (cursor);
  }
  const ideas = descendants
    .filter((row) => row.status === 'idea')
    .map((row) => ({ todo_id: String(row.id), title: text(row.title), leaf: !(Number(row.childCount) > 0), updatedAt: text(row.updatedAt) }));
  const idea_descendants = ideas.map(({ todo_id, title, leaf }) => ({ todo_id, title, leaf }));
  if (!options.readyChildren) {
    const leaves = ideas.filter((row) => row.leaf).length;
    return leaves
      ? { idea_descendants, warning: `${leaves} idea leaf/leaves under this plan will not start until moved to ready (pass ready_children: true)` }
      : { idea_descendants };
  }
  /** @type {string[]} */
  const readied = [];
  /** @type {{ todo_id: string, reason: string }[]} */
  const skipped = [];
  for (const row of ideas) {
    if (!row.leaf) continue;
    try {
      await updateTodo(dataDir(), client.workspaceFolder, row.todo_id, {
        expectedUpdatedAt: row.updatedAt,
        status: 'ready',
        appendChangelog: { kind: 'mcp-operator', text: `Moved to ready with the approved plan of ${rootId} by external MCP client "${client.name}".` },
      });
      readied.push(row.todo_id);
    } catch (error) {
      skipped.push({ todo_id: row.todo_id, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  if (readied.length) {
    recordOperatorEvent(client.workspaceFolder, 'plan_children_ready', `Moved ${readied.length} idea leaf/leaves under ${rootId} to ready`, { now: options.now(), dataDir: dataDir() });
  }
  return { idea_descendants, readied_children: readied, ...(skipped.length ? { ready_children_skipped: skipped } : {}) };
}

const DELEGATION_ID_MIN_PREFIX = 8;

/**
 * Read-only delegation view for an operator client (no calling chat needed).
 * Lookups go through this workspace's delegation index, so a delegation of
 * another workspace is reported as not found.
 *
 * @param {{ workspaceFolder: string }} client
 * @param {Record<string, any>} args
 */
async function showOperatorDelegation(client, args) {
  const delegationRef = text(args.delegation_id);
  const todoRef = text(args.todo_id);
  if (!delegationRef && !todoRef) throw new OperatorToolError('VALIDATION_ERROR', 'delegation_id or todo_id is required');
  const scopeKey = workspaceIndexKey(client.workspaceFolder);
  const inWorkspace = (/** @type {any} */ row) => Boolean(row) && workspaceIndexKey(row.workspaceFolder) === scopeKey;
  /** @type {any} */
  let row = null;
  /** @type {any} */
  let todo = null;
  /** @type {any[]} */
  let others = [];
  if (delegationRef) {
    const exact = getDelegationById(delegationRef);
    if (exact) {
      row = inWorkspace(exact) ? exact : null;
    } else if (delegationRef.length >= DELEGATION_ID_MIN_PREFIX && /^[0-9a-f-]+$/i.test(delegationRef)) {
      const lower = delegationRef.toLowerCase();
      const matches = listDelegationsForWorkspace(client.workspaceFolder).filter((candidate) => String(candidate.id).toLowerCase().startsWith(lower));
      if (matches.length > 1) throw new OperatorToolError('AMBIGUOUS', `Delegation id prefix is ambiguous: ${delegationRef}`);
      row = matches[0] || null;
    }
    if (!row) throw new OperatorToolError('NOT_FOUND', `Delegation not found in this workspace: ${delegationRef}`);
    const leafId = text(row.leafId);
    if (leafId) todo = (await getTodoRepository(dataDir()).resolveItem(client.workspaceFolder, leafId)).item;
    if (todo) todo = { ...todo };
  } else {
    todo = await resolveTodo(client.workspaceFolder, todoRef);
    const forTodo = listDelegationsForWorkspace(client.workspaceFolder)
      .filter((candidate) => text(candidate.leafId) === todo.id)
      .sort((left, right) => String(right.createdAt || '').localeCompare(String(left.createdAt || '')));
    row = forTodo.find((candidate) => candidate.assignment === 'review') || forTodo[0] || null;
    if (!row) throw new OperatorToolError('NOT_FOUND', `No delegation recorded for todo ${todo.id}`);
    others = forTodo.filter((candidate) => candidate.id !== row.id).map((candidate) => ({
      id: candidate.id,
      assignment: text(candidate.assignment),
      status: text(candidate.status),
      raw_verdict: resolveDelegationRecordVerdict(candidate),
      created_at: text(candidate.createdAt),
    }));
  }
  const source = String(row.report || '');
  const revision = `${row.id}:report:${createHash('sha256').update(source, 'utf8').digest('hex').slice(0, 16)}`;
  /** @type {any} */
  let page;
  try {
    page = paginateDetail(source, { cursor: args.cursor, revision, field: 'report' });
  } catch (err) {
    const code = /** @type {any} */ (err)?.code;
    throw new OperatorToolError(code === 'CONFLICT' ? 'CONFLICT' : 'VALIDATION_ERROR', err instanceof Error ? err.message : String(err));
  }
  const parsed = parseReviewFindings(source);
  const executor = row.executor && typeof row.executor === 'object' ? row.executor : {};
  const reviewer = todo ? findTodoReviewerForDelegation(todo, row.id) : null;
  return {
    delegation_id: row.id,
    todo_id: todo?.id || text(row.leafId),
    status: text(row.status),
    assignment: text(row.assignment),
    work_role: text(row.workRole),
    review_subject: text(row.reviewSubject),
    harness: text(executor.transport),
    model: text(executor.model),
    attempt_id: text(row.attemptId),
    created_at: text(row.createdAt),
    finished_at: text(row.finishedAt),
    raw_verdict: resolveDelegationRecordVerdict(row),
    server_verdict: reviewer
      ? { ...reviewer, todo_review_state: reviewer.subject_state }
      : null,
    findings: { ...summarizeParsedReviewFindings(parsed), items: parsed.findings },
    report: page.text,
    truncated: page.truncated,
    next_cursor: page.next_cursor,
    ...(others.length ? { other_delegations: others } : {}),
  };
}

function dataDir() {
  return getBuiltinMcpRuntimeDeps().dataDir || resolveDataPath();
}

/**
 * @param {number} ms
 * @param {AbortSignal} [signal]
 */
function delay(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve(undefined);
    }, { once: true });
  });
}

/**
 * Polls the run state until the chat is not busy, the timeout passes or the request is aborted.
 *
 * @param {OperatorChat} chat
 * @param {number} timeoutMs Capped at WAIT_MAX_MS.
 * @param {{ signal?: AbortSignal, now?: () => number }} options
 */
async function waitForIdle(chat, timeoutMs, { signal, now = Date.now }) {
  const deadline = now() + Math.min(timeoutMs, WAIT_MAX_MS);
  let run = describeRun(chat);
  while (run.busy && now() < deadline && !signal?.aborted) {
    await delay(Math.min(WAIT_POLL_MS, Math.max(0, deadline - now())), signal);
    run = describeRun(chat);
  }
  return run;
}

/**
 * @param {import('./mcp-external-clients.js').ExternalMcpClientInfo} client
 * @param {string} name
 * @param {Record<string, unknown>} args
 * @param {{ signal?: AbortSignal, now?: () => number }} [options]
 */
async function runTool(client, name, args, { signal, now = Date.now } = /** @type {any} */ ({})) {
  const journalOptions = { now: now(), dataDir: dataDir() };
  switch (name) {
    case 'operator_settings_get': {
      if (args.section === undefined) return { sections: OPERATOR_SETTINGS_SECTIONS };
      if (typeof args.section !== 'string') throw new OperatorToolError('VALIDATION_ERROR', 'section must be a string');
      const settings = readOperatorSettingsSection(args.section, { workspaceFolder: client.workspaceFolder, dataDir: dataDir() });
      if (settings === null) throw new OperatorToolError('VALIDATION_ERROR', 'Unknown or forbidden settings section');
      return { section: args.section, settings };
    }
    case 'operator_settings_set': {
      if (typeof args.section !== 'string') throw new OperatorToolError('VALIDATION_ERROR', 'section must be a string');
      const allowed = operatorSettingsWriteFields(args.section);
      if (!allowed) throw new OperatorToolError('VALIDATION_ERROR', 'Unknown or read-only settings section');
      if (!args.patch || typeof args.patch !== 'object' || Array.isArray(args.patch) || !Object.keys(args.patch).length) throw new OperatorToolError('VALIDATION_ERROR', 'patch must be a non-empty object');
      const patch = /** @type {Record<string, any>} */ (args.patch);
      if (args.section === 'autoTitle' && patch.autoTitle && typeof patch.autoTitle === 'object') {
        for (const key of Object.keys(patch.autoTitle)) if (/(?:secret|token|api.?key|credential|account|auth|role|approval|human.?gate|allowSelfOrigin|browser|network)/i.test(key) || !['mode', 'source', 'provider', 'model'].includes(key)) throw new OperatorToolError('VALIDATION_ERROR', `Field autoTitle.${key} is not operator-tunable`);
      }
      if (args.section === 'chatAutoArchive' && patch.chatAutoArchive && typeof patch.chatAutoArchive === 'object') {
        for (const key of Object.keys(patch.chatAutoArchive)) if (/(?:secret|token|api.?key|credential|account|auth|role|approval|human.?gate|allowSelfOrigin|browser|network)/i.test(key) || !['enabled', 'skipFavorites', 'idleUnit', 'idleValue'].includes(key)) throw new OperatorToolError('VALIDATION_ERROR', `Field chatAutoArchive.${key} is not operator-tunable`);
      }
      for (const key of Object.keys(args.patch)) {
        // Delegation fields come from the schema allow-list (no secrets there);
        // the name heuristic would wrongly refuse e.g. continue_cross_role_sessions.
        const deniedName = args.section !== 'delegation'
          && /(?:secret|token|api.?key|credential|account|auth|role|approval|human.?gate|allowSelfOrigin|browser|network)/i.test(key);
        if (deniedName || !allowed.includes(key)) throw new OperatorToolError('VALIDATION_ERROR', `Field ${key} is not operator-tunable in ${args.section}`);
      }
      assertOperatorLease({ workspaceFolder: client.workspaceFolder, sessionId: client.sessionId || client.id, clientId: client.id, clientName: client.name }, journalOptions);
      if (args.confirm !== true) throw new OperatorToolError('VALIDATION_ERROR', 'confirm must be true');
      if (!text(args.reason)) throw new OperatorToolError('VALIDATION_ERROR', 'reason is required');
      const before = readOperatorSettingsSection(args.section, { workspaceFolder: client.workspaceFolder, dataDir: dataDir() });
      if (args.section === 'operatorGrants') {
        // Owner-side channel: the external operator grants or revokes; the internal
        // operator never reaches this tool. Each change is audited by setOperatorGrant.
        for (const [grantId, granted] of Object.entries(patch)) {
          if (typeof granted !== 'boolean') throw new OperatorToolError('VALIDATION_ERROR', `${grantId} must be a boolean`);
        }
        for (const [grantId, granted] of Object.entries(patch)) {
          setOperatorGrant({ grantId, granted, principal: 'external_operator', actor: client.name || client.id, reason: text(args.reason) }, { dataDir: dataDir() });
        }
        const after = readOperatorSettingsSection(args.section, { workspaceFolder: client.workspaceFolder, dataDir: dataDir() });
        recordOperatorEvent(client.workspaceFolder, 'settings_patch', `Operator grants changed: ${JSON.stringify(patch)}; reason: ${text(args.reason)}`, journalOptions);
        return { section: args.section, before, after };
      }
      if (args.section === 'delegation') {
        // Same validators and store as PATCH /api/delegation-settings; an invalid
        // value is refused and nothing is written.
        try {
          saveDelegationSettings(client.workspaceFolder, patch, { dataDir: dataDir() });
        } catch (err) {
          if (/** @type {any} */ (err)?.code === 'VALIDATION') throw new OperatorToolError('VALIDATION_ERROR', /** @type {Error} */ (err).message);
          throw err;
        }
      } else {
        const settings = loadSettings();
        const patchResult = await applySettingsPatch({ body: args.patch }, settings);
        if (patchResult.error) throw new OperatorToolError('VALIDATION_ERROR', patchResult.error.message);
        if (!patchResult.changed) throw new OperatorToolError('VALIDATION_ERROR', 'patch contains no valid settings changes');
        try {
          saveSettings(settings);
        } catch (err) {
          // The registry write guard refuses (403/409); never report it as an internal error.
          if (isWorkspaceWriteRefusal(err)) throw new OperatorToolError('CONFLICT', `Workspace registry write refused: ${/** @type {any} */ (err).code}`);
          throw err;
        }
      }
      const after = readOperatorSettingsSection(args.section, { workspaceFolder: client.workspaceFolder, dataDir: dataDir() });
      recordOperatorEvent(client.workspaceFolder, 'settings_patch', `Settings ${args.section} changed: ${JSON.stringify({ before, after })}; reason: ${text(args.reason)}`, journalOptions);
      broadcastChatListChanged({ reason: 'settings' });
      return { section: args.section, before, after };
    }
    case 'unclassified_errors': {
      const limit = args.limit === undefined ? 20 : Number(args.limit);
      if (!Number.isFinite(limit) || limit < 1) throw new OperatorToolError('VALIDATION_ERROR', 'limit must be a positive number');
      let sinceMs = 0;
      if (args.since !== undefined && args.since !== '') {
        sinceMs = typeof args.since === 'string' ? Date.parse(args.since) : NaN;
        if (!Number.isFinite(sinceMs)) throw new OperatorToolError('VALIDATION_ERROR', 'since must be an ISO date-time');
      }
      const rows = await listUnclassifiedSignatures({ dataDir: dataDir(), includeAcked: args.include_acked === true, includeContext: true, sync: false });
      const mine = canonicalPath(client.workspaceFolder);
      return {
        items: rows
          .filter((row) => !sinceMs || Date.parse(row.lastSeenAt) >= sinceMs)
          .slice(0, Math.min(Math.floor(limit), 100))
          .map((row) => ({
            signature_id: row.id,
            category: row.category,
            harness: row.harness,
            model: row.model,
            count: row.count,
            first_seen: row.firstSeenAt,
            last_seen: row.lastSeenAt,
            acked: row.ack.state === 'acked',
            message: redactUnclassifiedText(row.message),
            last_context: row.lastContext
              ? { chat_id: redactUnclassifiedText(row.lastContext.chatId, 128), same_workspace: Boolean(mine) && canonicalPath(row.lastContext.workspaceFolder) === mine }
              : null,
          })),
      };
    }
    case 'operator_handoff': {
      if (args.release === true) {
        // End of an emergency session: hand the lease back so the internal
        // operator acts again at once instead of after the TTL. Only the holder's
        // own lease is removed; another operator's lease stays untouched.
        const scope = { workspaceFolder: targetWorkspace(client, args), sessionId: client.sessionId || client.id };
        const released = releaseOperatorLease(scope, journalOptions);
        if (released.released) recordOperatorEvent(scope.workspaceFolder, 'lease_release', `Operator lease released by ${client.name || client.id}`, journalOptions);
        return { released: released.released, lease: released.lease };
      }
      const result = operatorHandoff({ workspaceFolder: targetWorkspace(client, args), clientId: client.id, clientName: client.name, sessionId: client.sessionId || client.id }, { takeover: args.takeover === true }, journalOptions);
      if (!result.ok) throw new OperatorToolError('OPERATOR_LEASE_HELD', `Workspace is operated by ${result.lease.client_name} until ${result.lease.expires_at}; pass takeover=true to take over explicitly`);
      return compactOperatorHandoff(result, args, now());
    }

    case 'operator_propose': {
      const item = await resolveTodo(client.workspaceFolder, text(args.todo_id));
      try {
        const { createOperatorProposalCard } = await import('../decisions/operator-proposal.js');
        const card = await createOperatorProposalCard(dataDir(), {
          workspaceFolder: client.workspaceFolder, todoId: item.id, action: text(args.action),
          params: args.params && typeof args.params === 'object' ? args.params : {}, title: text(args.title), summary: text(args.summary),
          producer: `operator:${client.id}`,
        });
        return { decision_id: card.id, status: card.status, todo_id: item.id };
      } catch (error) {
        if (error?.code === 'VALIDATION') throw new OperatorToolError('VALIDATION_ERROR', error.message);
        throw error;
      }
    }
    case 'operator_triage_propose': {
      const item = await resolveTodo(client.workspaceFolder, text(args.todo_id));
      try {
        const { createTriageProposalCard } = await import('../decisions/triage-proposal.js');
        const card = await createTriageProposalCard(dataDir(), {
          workspaceFolder: client.workspaceFolder, todoId: item.id, options: args.options, recommended: text(args.recommended),
          why: text(args.why), title: text(args.title), summary: text(args.summary),
          evidence: Array.isArray(args.evidence) ? args.evidence : [], producer: `operator:${client.id}`,
        });
        return { decision_id: card.id, status: card.status, todo_id: item.id };
      } catch (error) {
        if (error?.code === 'VALIDATION') throw new OperatorToolError('VALIDATION_ERROR', error.message);
        if (error?.code === 'TRIAGE_DAILY_LIMIT') throw new OperatorToolError('TRIAGE_DAILY_LIMIT', error.message);
        throw error;
      }
    }
    case 'operator_note': {
      const scope = { workspaceFolder: client.workspaceFolder, clientId: client.id, clientName: client.name, sessionId: client.sessionId || client.id };
      if (args.operation === 'add') return addOperatorNote(scope, { kind: args.kind, text: args.text, todoId: args.todo_id, expiresAt: args.expires_at }, journalOptions);
      if (args.operation === 'resolve') return resolveOperatorNote(client.workspaceFolder, text(args.id), journalOptions);
      throw new OperatorToolError('VALIDATION_ERROR', 'operation must be add or resolve');
    }
    case 'operator_todo_reserve':
    case 'operator_todo_release': {
      assertOperatorLease({ workspaceFolder: client.workspaceFolder, sessionId: client.sessionId || client.id, clientId: client.id, clientName: client.name }, journalOptions);
      const item = await resolveTodo(client.workspaceFolder, text(args.todo_id));
      const release = name === 'operator_todo_release';
      const hours = args.hours === undefined ? 4 : Number(args.hours);
      if (!release && (!Number.isFinite(hours) || hours <= 0 || hours > 24)) throw new OperatorToolError('VALIDATION_ERROR', 'hours must be greater than 0 and at most 24');
      if (release && item.reservedBy?.kind === 'operator' && item.reservedBy.clientId !== client.id) throw new OperatorToolError('CONFLICT', 'Todo is reserved by another operator client');
      const reservedBy = release ? null : { kind: 'operator', clientId: client.id, until: new Date(now() + hours * 3_600_000).toISOString() };
      await updateTodo(dataDir(), client.workspaceFolder, item.id, {
        expectedUpdatedAt: item.updatedAt,
        reservedBy,
        appendChangelog: { kind: 'mcp-operator', text: release ? `Operator reservation released${text(args.reason) ? `: ${text(args.reason)}` : ''}.` : `Reserved for operator until ${reservedBy.until}${text(args.reason) ? `: ${text(args.reason)}` : ''}.` },
      });
      recordOperatorEvent(client.workspaceFolder, release ? 'todo_release' : 'todo_reserve', release ? `Released operator reservation for ${item.id}` : `Reserved ${item.id} for operator until ${reservedBy.until}`, journalOptions);
      return { todo_id: item.id, reserved_by: reservedBy };
    }
    case 'operator_model_overrides': {
      const operation = text(args.operation);
      if (operation === 'list') {
        const snapshot = readModelPickOverrides();
        const overrides = snapshot.overrides.filter((row) => row.scope === 'global' || row.workspaceFolder === client.workspaceFolder.toLowerCase());
        const visibleIds = new Set(overrides.map((row) => row.id));
        return { state: snapshot.state, error: snapshot.error, etag: snapshot.etag, overrides, audit: snapshot.audit.filter((row) => visibleIds.has(row.id)) };
      }
      const ifMatch = requireIfMatch(args.if_match);
      if (operation === 'create') return checkedWrite(createModelPickOverride({
        override: { action: args.action, scope: args.scope || 'workspace', workspaceFolder: args.scope === 'global' ? '' : client.workspaceFolder, targetHarness: args.harness, targetModel: args.model, targetRole: args.role, reason: args.reason, expiresAt: args.expires_at },
        createdBy: `mcp-operator:${client.id}`, source: 'external-operator', ifMatch, now: now(),
      }));
      if (operation === 'revoke') {
        const snapshot = readModelPickOverrides();
        const row = snapshot.overrides.find((item) => item.id === text(args.id));
        if (!row || (row.scope === 'workspace' && row.workspaceFolder !== client.workspaceFolder.toLowerCase())) throw new OperatorToolError('NOT_FOUND', 'override not found in this workspace');
        return checkedWrite(revokeModelPickOverride({ id: row.id, ifMatch, now: now(), by: `mcp-operator:${client.id}`, reason: text(args.reason) }));
      }
      throw new OperatorToolError('VALIDATION_ERROR', 'operation must be list, create or revoke');
    }

    case 'operator_model_profiles': {
      const operation = text(args.operation);
      if (operation === 'get') {
        const snapshot = readModelRoleConfig();
        return { state: snapshot.state, error: snapshot.error, etag: snapshot.etag, roles: snapshot.roles, rotation: snapshot.rotation, weights: snapshot.weights };
      }
      if (operation !== 'patch') throw new OperatorToolError('VALIDATION_ERROR', 'operation must be get or patch');
      const ifMatch = requireIfMatch(args.if_match);
      const delta = {};
      if (args.rotation !== undefined) delta.rotation = args.rotation;
      if (args.weights !== undefined) delta.weights = args.weights;
      if (args.rolesDelta !== undefined) {
        assertOperatorLease({ workspaceFolder: client.workspaceFolder, sessionId: client.sessionId || client.id, clientId: client.id, clientName: client.name }, journalOptions);
        if (args.confirm !== true || !text(args.reason)) throw new OperatorToolError('VALIDATION_ERROR', 'rolesDelta changes require confirm:true and a reason');
        delta.roles = args.rolesDelta;
      }
      if (!Object.keys(delta).length) throw new OperatorToolError('VALIDATION_ERROR', 'rotation or weights is required');
      try {
        const result = checkedWrite(writeModelRoleConfig({ delta, ifMatch }));
        if (args.rolesDelta !== undefined) recordOperatorEvent(client.workspaceFolder, 'model_roles_delta', `Model role policy changed: ${text(args.reason)}`, journalOptions);
        return result;
      }
      catch (err) { if (err instanceof ModelRoleConfigError) throw new OperatorToolError('VALIDATION_ERROR', err.message); throw err; }
    }

    case 'operator_favorites': {
      const operation = text(args.operation);
      const harness = text(args.harness);
      const role = text(args.role);
      if (role && !MODEL_PICK_ROLES.includes(role)) throw new OperatorToolError('VALIDATION_ERROR', 'role must be plan, implement, review or fix');
      const backend = harness ? getBuiltinHarnessBackend(harness) : null;
      if (harness && !backend) throw new OperatorToolError('VALIDATION_ERROR', 'unknown harness');
      const settings = loadSettings();
      const etag = favoritesEtag(settings);
      if (operation === 'list') {
        const rows = backend ? [backend] : ['sdk', 'claude', 'codex', 'antigravity', 'opencode', 'openrouter', 'deepseek', 'qwen', 'mistral', 'codebuddy', 'zai', 'mimo'].map(getBuiltinHarnessBackend).filter(Boolean);
        return { etag, favorites: Object.fromEntries(rows.map((row) => [row.id, normalizeChatEnabledModels(role && Object.prototype.hasOwnProperty.call(settings.delegationRoleFavorites?.[row.id] || {}, role)
          ? settings.delegationRoleFavorites[row.id][role]
          : settings[row.enabledModelsKey])])), role: role || null,
          role_overrides: settings.delegationRoleFavorites || {} };
      }
      if (operation !== 'set' || !backend) throw new OperatorToolError('VALIDATION_ERROR', 'set requires a harness');
      if (!Array.isArray(args.models) || args.models.some((model) => typeof model !== 'string')) throw new OperatorToolError('VALIDATION_ERROR', 'models must be an array of strings');
      if (requireIfMatch(args.if_match) !== etag) throw new OperatorToolError('CONFLICT', 'Settings favorites changed; list again');
      const models = backend.normalizeEnabledModels ? backend.normalizeEnabledModels(normalizeChatEnabledModels(args.models)) : normalizeChatEnabledModels(args.models);
      if (role) {
        const current = settings.delegationRoleFavorites && typeof settings.delegationRoleFavorites === 'object' ? settings.delegationRoleFavorites : {};
        settings.delegationRoleFavorites = { ...current, [backend.id]: { ...(current[backend.id] || {}), [role]: models } };
      } else if (models.length) settings[backend.enabledModelsKey] = models;
      else delete settings[backend.enabledModelsKey];
      saveSettings(settings);
      return { harness: backend.id, models, etag: favoritesEtag(settings) };
    }

    case 'operator_model_stats': {
      const role = text(args.role);
      if (!MODEL_PICK_ROLES.includes(role)) throw new OperatorToolError('VALIDATION_ERROR', 'role must be plan, implement, review or fix');
      const report = await buildHarnessDiagnosticsReport({ role, workspaceFolder: client.workspaceFolder, dataDir: dataDir(), range: { from: new Date(now() - 7 * 86400000).toISOString(), to: new Date(now()).toISOString() } });
      return { role, generated_at: report.generated_at, selection: report.selection, plan_pace: report.plan_pace, models: report.models };
    }
    case 'operator_delegation_show':
      return showOperatorDelegation(/** @type {any} */ (client), args);

    case 'operator_chat_status':
      return describeRun(await resolveChat(client, args.chat));

    case 'operator_chat_wait': {
      const chat = await resolveChat(client, args.chat);
      const requested = Number(args.timeout_ms);
      const timeoutMs = Number.isFinite(requested) && requested > 0 ? requested : WAIT_DEFAULT_MS;
      const run = await waitForIdle(chat, timeoutMs, { signal, now });
      return { ...run, timed_out: run.busy };
    }

    case 'operator_chat_send': {
      const chat = await resolveChat(client, args.chat);
      const message = text(args.text);
      const key = text(args.idempotency_key);
      if (!message) throw new OperatorToolError('VALIDATION_ERROR', 'text is required');
      if (!key) throw new OperatorToolError('VALIDATION_ERROR', 'idempotency_key is required');
      const waitMs = Number(args.wait_idle_ms);
      if (Number.isFinite(waitMs) && waitMs > 0) await waitForIdle(chat, waitMs, { signal, now });
      const deliver = text(args.deliver) || 'auto';
      if (!['auto', 'queue', 'start'].includes(deliver)) throw new OperatorToolError('VALIDATION_ERROR', 'deliver must be auto, queue or start');
      const requestId = `external:${client.id}:${key}`;
      const queueMessage = async () => {
        const res = await enqueueMailboxMessage({
          fromChatId: `operator:${client.id}`,
          toChatId: chat.id,
          kind: 'operator',
          body: message,
          extraInstructions: client.name,
          idempotencyKey: requestId,
        });
        if (!res.ok) throw new OperatorToolError('CONFLICT', res.error || 'operator message was not queued');
        const row = res.message || {};
        return {
          chat_id: chat.id,
          message_id: row.id,
          status: row.status,
          queued: row.status === 'queued',
          accepted: row.status === 'delivered',
          run_id: row.recipientRunId || row.runId || undefined,
        };
      };
      // A key that already went through the mailbox must replay there, even when
      // the chat is idle by now; starting it directly would send it twice.
      if (deliver === 'queue' || (deliver === 'auto' && findMailboxByIdempotencyKey(requestId))) return queueMessage();
      try {
        const started = await startChatRun({
          chatId: chat.id,
          prompt: message,
          mode: normalizeSdkMode(chat.sdkMode),
          requestId,
          displayText: message,
          origin: { kind: 'operator', clientId: client.id, clientName: client.name },
          selectedSkillIds: Array.isArray(args.selected_skill_ids) ? args.selected_skill_ids : [],
        });
        return { chat_id: chat.id, run_id: started.runId, accepted: started.accepted };
      } catch (err) {
        if (deliver === 'auto' && /** @type {any} */ (err)?.code === 'recipient_busy') return queueMessage();
        throw err;
      }
    }

    case 'operator_chat_stop': {
      const chat = await resolveChat(client, args.chat);
      const before = describeRun(chat);
      if (!before.busy && !before.waiting_for_input) return { ...before, stopped: false };
      await cancelChatRun(/** @type {{ chatId: string, runId?: string }} */ ({
        chatId: chat.id,
        runId: before.run_id,
        reason: 'external_operator_stop',
      }));
      return { ...describeRun(chat), stopped: true };
    }

    case 'operator_guide':
      return { markdown: readOperatorPlaybook(client.workspaceFolder) };

    case 'operator_prompt_change_propose':
      return callMcpOperatorPromptProposalTool(client, args);

    case 'operator_watcher_status':
      return { ...await describeWatcher(targetWorkspace(client, args), { includeHostHistory: args.include_host_history === true }), supervisor: readSupervisorStatus({ statePath: path.join(dataDir(), 'supervisor-state.json') }) };

    case 'operator_watcher_reset': {
      if (args.confirm !== true) throw new OperatorToolError('VALIDATION_ERROR', 'confirm must be true');
      const before = await describeWatcher(client.workspaceFolder);
      if (args.all_blocked === true && Array.isArray(args.todo_ids)) {
        throw new OperatorToolError('VALIDATION_ERROR', 'all_blocked and todo_ids are mutually exclusive');
      }
      const todoIds = Array.isArray(args.todo_ids)
        ? await Promise.all(args.todo_ids.map(async (ref) => (await resolveTodo(client.workspaceFolder, text(ref))).id))
        : null;
      // Locked read-modify-write: the blockedBackoff entries are filtered from the
      // row read under the store lock, so a concurrent cycle close is never lost.
      const result = mutateWorkspaceWatcherRow(client.workspaceFolder, ({ row }) => {
        const patch = { failures: {}, backoffUntil: '' };
        if (args.all_blocked === true) patch.blockedBackoff = {};
        else if (todoIds) {
          patch.blockedBackoff = Object.fromEntries(
            Object.entries(row.blockedBackoff || {}).filter(([id]) => !todoIds.includes(id)),
          );
        }
        return patch;
      }, { dataDir: dataDir() });
      if (!result.ok) throw new OperatorToolError('CONFLICT', `watcher reset failed: ${result.reason || 'unknown'}`);
      // Same live refresh the Settings "Clear backoff" path sends via applyWorkspaceWatcherPatch.
      broadcastWorkspaceWatcherChanged();
      return {
        before: { backoff_until: before.backoff_until, failures: before.failures, blocked_backoff: before.blocked_backoff },
        after: await describeWatcher(client.workspaceFolder),
      };
    }

    case 'operator_watcher_pause': {
      const target = targetWorkspace(client, args);
      assertOperatorLease({ workspaceFolder: target, sessionId: client.sessionId || client.id, clientId: client.id, clientName: client.name }, journalOptions);
      if (args.confirm !== true) throw new OperatorToolError('VALIDATION_ERROR', 'confirm must be true');
      if (typeof args.paused !== 'boolean') throw new OperatorToolError('VALIDATION_ERROR', 'paused must be a boolean');
      applyWorkspaceWatcherPatch({
        dataDir: dataDir(),
        workspaceFolder: target,
        patch: { paused: args.paused },
      });
      recordOperatorEvent(target, 'watcher_pause', args.paused ? 'Workspace Watcher paused' : 'Workspace Watcher resumed', journalOptions);
      return await describeWatcher(target);
    }

    case 'operator_watcher_clear_stop': {
      const target = targetWorkspace(client, args);
      assertOperatorLease({ workspaceFolder: target, sessionId: client.sessionId || client.id, clientId: client.id, clientName: client.name }, journalOptions);
      if (args.confirm !== true) throw new OperatorToolError('VALIDATION_ERROR', 'confirm must be true');
      const result = await clearWorkspaceWatcherStop({ dataDir: dataDir(), workspaceFolder: target });
      if (result.stopReason) {
        recordOperatorEvent(target, 'watcher_clear_stop', `Workspace Watcher stop cleared: ${result.stopReason}`, journalOptions);
      }
      return {
        cleared_stop_reason: result.stopReason,
        ...(result.unblockedTodoIds ? { unblocked_todo_ids: result.unblockedTodoIds } : {}),
        after: await describeWatcher(target),
      };
    }

    case 'operator_watcher_limits': {
      const target = targetWorkspace(client, args);
      if (args.limits === undefined) return (await describeWatcher(target)).limits;
      assertOperatorLease({ workspaceFolder: target, sessionId: client.sessionId || client.id, clientId: client.id, clientName: client.name }, journalOptions);
      if (args.confirm !== true) throw new OperatorToolError('VALIDATION_ERROR', 'confirm must be true');
      const limits = args.limits;
      if (!limits || typeof limits !== 'object' || Array.isArray(limits) || Object.keys(limits).length === 0) {
        throw new OperatorToolError('VALIDATION_ERROR', 'limits must be a non-empty object');
      }
      /** @type {Record<string, number>} */
      const patch = {};
      for (const [key, value] of Object.entries(limits)) {
        const bounds = /** @type {Record<string, { min: number, max: number }>} */ (OPERATOR_WATCHER_LIMITS)[key];
        if (!bounds) {
          throw new OperatorToolError('VALIDATION_ERROR', `limit "${key}" is not operator-tunable (allowed: ${Object.keys(OPERATOR_WATCHER_LIMITS).join(', ')})`);
        }
        if (!Number.isInteger(value) || value < bounds.min || value > bounds.max) {
          throw new OperatorToolError('VALIDATION_ERROR', `${key} must be an integer ${bounds.min}..${bounds.max}`);
        }
        patch[key] = /** @type {number} */ (value);
      }
      const before = (await describeWatcher(target)).limits;
      const effectiveCeiling = patch.maxParallelCeiling ?? before.maxParallelCeiling ?? 5;
      if ((patch.maxParallel ?? before.maxParallel ?? 1) > effectiveCeiling) {
        throw new OperatorToolError('VALIDATION_ERROR', 'maxParallel cannot exceed maxParallelCeiling; set both limits together');
      }
      applyWorkspaceWatcherPatch({ dataDir: dataDir(), workspaceFolder: target, patch: { policy: patch } });
      const after = (await describeWatcher(target)).limits;
      recordOperatorEvent(target, 'watcher_limits', `Watcher limits changed: ${Object.keys(patch).map((key) => `${key} ${before[key]}->${after[key]}`).join(', ')}`, journalOptions);
      return { before, after };
    }

    case 'operator_watcher_policy': {
      const target = targetWorkspace(client, args);
      if (args.patch === undefined) return await readOperatorPolicy(target);
      assertOperatorLease({ workspaceFolder: target, sessionId: client.sessionId || client.id, clientId: client.id, clientName: client.name }, journalOptions);
      if (args.confirm !== true) throw new OperatorToolError('VALIDATION_ERROR', 'confirm must be true');
      const raw = args.patch;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length === 0) throw new OperatorToolError('VALIDATION_ERROR', 'patch must be a non-empty object');
      const { worktree, worktreeCleanup, ...rest } = /** @type {Record<string, any>} */ (raw);
      let sensitive = false;
      if (worktreeCleanup !== undefined) {
        if (!worktreeCleanup || typeof worktreeCleanup !== 'object' || Array.isArray(worktreeCleanup)) throw new OperatorToolError('VALIDATION_ERROR', 'worktreeCleanup must be an object');
        for (const key of Object.keys(worktreeCleanup)) {
          if (!OPERATOR_WORKTREE_CLEANUP_FIELDS.includes(key)) throw new OperatorToolError('VALIDATION_ERROR', `worktreeCleanup.${key} is unknown (allowed: ${OPERATOR_WORKTREE_CLEANUP_FIELDS.join(', ')})`);
        }
        sensitive = true;
      }
      for (const [key, value] of Object.entries(rest)) {
        const spec = /** @type {Record<string, { sensitive: boolean, type?: string }>} */ (OPERATOR_WATCHER_POLICY_FIELDS)[key];
        if (!spec) {
          const hint = ['mode', 'enabled', 'stopReason', 'stop_reason', 'paused'].includes(key) ? ' (use operator_watcher_mode / operator_watcher_pause)' : '';
          throw new OperatorToolError('VALIDATION_ERROR', `policy field "${key}" is not a Watcher policy field${hint} (allowed: ${Object.keys(OPERATOR_WATCHER_POLICY_FIELDS).join(', ')}, worktree.*)`);
        }
        validateOperatorPolicyValue(key, value, spec.type);
        if (spec.sensitive) sensitive = true;
      }
      if (worktree !== undefined) {
        if (!worktree || typeof worktree !== 'object' || Array.isArray(worktree)) throw new OperatorToolError('VALIDATION_ERROR', 'worktree must be an object');
        for (const key of Object.keys(worktree)) {
          if (!/** @type {Record<string, boolean>} */ (OPERATOR_WATCHER_WORKTREE_FIELDS)[key]) throw new OperatorToolError('VALIDATION_ERROR', `worktree.${key} is unknown (allowed: ${Object.keys(OPERATOR_WATCHER_WORKTREE_FIELDS).join(', ')})`);
        }
        sensitive = true;
        if (worktree.dirtyPolicy !== undefined && !['block', 'head', 'snapshot'].includes(worktree.dirtyPolicy)) throw new OperatorToolError('VALIDATION_ERROR', 'worktree.dirtyPolicy must be block, head or snapshot');
        if (worktree.prepareCommand !== undefined && !(Array.isArray(worktree.prepareCommand) && worktree.prepareCommand.every((part) => typeof part === 'string'))) throw new OperatorToolError('VALIDATION_ERROR', 'worktree.prepareCommand must be an argv string array');
        for (const key of OPERATOR_WATCHER_WORKTREE_STRING_FIELDS) {
          if (worktree[key] !== undefined && typeof worktree[key] !== 'string') throw new OperatorToolError('VALIDATION_ERROR', `worktree.${key} must be a string`);
        }
      }
      if (rest.executionMode !== undefined && !['project', 'worktree'].includes(rest.executionMode)) throw new OperatorToolError('VALIDATION_ERROR', 'executionMode must be project or worktree');
      if (rest.planApprovalScope !== undefined && !['leaf', 'root'].includes(rest.planApprovalScope)) throw new OperatorToolError('VALIDATION_ERROR', 'planApprovalScope must be leaf or root');
      if (rest.feedbackTriage !== undefined && !['off', 'propose', 'auto'].includes(rest.feedbackTriage)) throw new OperatorToolError('VALIDATION_ERROR', 'feedbackTriage must be off, propose or auto');
      if (sensitive && !text(args.reason)) throw new OperatorToolError('VALIDATION_ERROR', 'a reason is required when changing sensitive policy fields');
      const before = await readOperatorPolicy(target);
      const ceiling = rest.maxParallelCeiling ?? before.maxParallelCeiling ?? 5;
      if (rest.maxParallel !== undefined || rest.maxParallelCeiling !== undefined) {
        if ((rest.maxParallel ?? before.maxParallel ?? 1) > ceiling) throw new OperatorToolError('VALIDATION_ERROR', 'maxParallel cannot exceed maxParallelCeiling; set both limits together');
      }
      try {
        // Validate the janitor block up front (same validator as Settings), patch
        // the Watcher, and only then write the janitor block: a refusal on either
        // side leaves nothing half-applied.
        if (worktreeCleanup !== undefined) mergeCleanupPatch({}, worktreeCleanup);
        if (Object.keys(rest).length > 0 || worktree !== undefined) {
          applyWorkspaceWatcherPatch({ dataDir: dataDir(), workspaceFolder: target, patch: { policy: { ...rest, ...(worktree !== undefined ? { worktree } : {}) } } });
        }
        if (worktreeCleanup !== undefined) saveExecutionSettings(target, { cleanup: worktreeCleanup }, { dataDir: dataDir() });
      } catch (err) {
        if (/** @type {any} */ (err)?.code === 'VALIDATION') throw new OperatorToolError('VALIDATION_ERROR', /** @type {Error} */ (err).message);
        throw err;
      }
      const after = await readOperatorPolicy(target);
      const changed = Object.keys(after).filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
      recordOperatorEvent(target, 'watcher_policy', `Watcher policy changed (${changed.join(', ') || 'no change'})${text(args.reason) ? `: ${text(args.reason)}` : ''}`, journalOptions);
      broadcastWorkspaceWatcherChanged();
      return { changed, before, after };
    }

    case 'operator_watcher_mode': {
      const target = targetWorkspace(client, args);
      assertOperatorLease({ workspaceFolder: target, sessionId: client.sessionId || client.id, clientId: client.id, clientName: client.name }, journalOptions);
      if (args.confirm !== true) throw new OperatorToolError('VALIDATION_ERROR', 'confirm must be true');
      const reason = text(args.reason);
      if (!reason) throw new OperatorToolError('VALIDATION_ERROR', 'reason is required');
      if (args.mode !== undefined && !['off', 'observe', 'autopilot'].includes(String(args.mode))) throw new OperatorToolError('VALIDATION_ERROR', 'mode must be off, observe or autopilot');
      if (args.enabled !== undefined && typeof args.enabled !== 'boolean') throw new OperatorToolError('VALIDATION_ERROR', 'enabled must be a boolean');
      if (args.stop_reason !== undefined && typeof args.stop_reason !== 'string') throw new OperatorToolError('VALIDATION_ERROR', 'stop_reason must be a string');
      if (args.mode === undefined && args.enabled === undefined && args.stop_reason === undefined) {
        throw new OperatorToolError('VALIDATION_ERROR', 'pass at least one of mode, enabled, stop_reason');
      }
      const readState = async () => {
        const view = /** @type {any} */ (await getWorkspaceWatcherView({ dataDir: dataDir(), workspaceFolder: target }));
        const watcher = view?.watcher || {};
        return { mode: watcher.mode || 'off', enabled: watcher.enabled !== false, paused: watcher.paused === true, stop_reason: watcher.stopReason || '' };
      };
      const before = await readState();
      /** @type {Record<string, any>} */
      const patch = {};
      if (args.mode !== undefined) patch.mode = args.mode;
      if (args.enabled !== undefined) patch.enabled = args.enabled;
      const stopReason = args.stop_reason === undefined ? undefined : text(args.stop_reason);
      if (stopReason) patch.stopReason = stopReason;
      if (Object.keys(patch).length) applyWorkspaceWatcherPatch({ dataDir: dataDir(), workspaceFolder: target, patch });
      /** @type {Record<string, any>} */
      let cleared = null;
      // Clearing goes through the "Clear stop" path so a loop-guard stop also
      // releases what the loop guard parked, exactly like Settings.
      if (stopReason === '' && before.stop_reason) {
        const result = await clearWorkspaceWatcherStop({ dataDir: dataDir(), workspaceFolder: target });
        cleared = { cleared_stop_reason: result.stopReason, ...(result.unblockedTodoIds ? { unblocked_todo_ids: result.unblockedTodoIds } : {}) };
      }
      const after = await readState();
      const changes = Object.keys(after).filter((key) => JSON.stringify(/** @type {any} */ (before)[key]) !== JSON.stringify(/** @type {any} */ (after)[key]));
      recordOperatorEvent(target, 'watcher_mode', `Watcher ${changes.map((key) => `${key} ${JSON.stringify(/** @type {any} */ (before)[key])}->${JSON.stringify(/** @type {any} */ (after)[key])}`).join(', ') || 'unchanged'}: ${reason}`, journalOptions);
      broadcastWorkspaceWatcherChanged();
      return { changed: changes, before, after, ...(cleared || {}) };
    }

    case 'operator_restart': {
      assertOperatorLease({ workspaceFolder: client.workspaceFolder, sessionId: client.sessionId || client.id, clientId: client.id, clientName: client.name }, journalOptions);
      if (args.confirm !== true) throw new OperatorToolError('VALIDATION_ERROR', 'confirm must be true');
      const mode = args.mode === undefined ? 'drain' : args.mode;
      if (mode !== 'drain' && mode !== 'fast') throw new OperatorToolError('VALIDATION_ERROR', 'mode must be drain or fast');
      const outcome = requestOperatorServerRestart({ mode, source: { via: 'mcp:operator_restart', client: client.name || client.id || '', reason: text(args.reason) } });
      if (!outcome.ok) throw new OperatorToolError('PRECONDITION_FAILED', `restart refused (${outcome.status}): ${outcome.error}${outcome.awaitingHumanChats ? ` (chats waiting for the user's answer: ${(outcome.awaitingChatIds || []).join(', ')})` : ''}`);
      recordOperatorEvent(client.workspaceFolder, 'server_restart', `Server restart requested (${mode})${text(args.reason) ? `: ${text(args.reason)}` : ''}`, journalOptions);
      return outcome;
    }

    case 'operator_server_status': {
      const uptimeSeconds = Math.round(process.uptime());
      const metrics = readServerMetrics();
      return { routes: metrics?.routes || [], tools: metrics?.tools || [], loop_blocks: metrics?.loop_blocks || null, loop_blocks_by_tool: metrics?.loop_blocks_by_tool || [], storage_queue: metrics?.storage_queue || {}, ready: true, pid: process.pid, uptime_seconds: uptimeSeconds, started_at: new Date(now() - uptimeSeconds * 1000).toISOString(), node: process.version, metrics, backup: getAutoBackupStatus() };
    }

    case 'operator_scout_enable': {
      assertOperatorLease({ workspaceFolder: client.workspaceFolder, sessionId: client.sessionId || client.id, clientId: client.id, clientName: client.name }, journalOptions);
      if (args.confirm !== true) throw new OperatorToolError('VALIDATION_ERROR', 'confirm must be true');
      if (typeof args.enabled !== 'boolean') throw new OperatorToolError('VALIDATION_ERROR', 'enabled must be a boolean');
      applyWorkspaceWatcherPatch({ dataDir: dataDir(), workspaceFolder: client.workspaceFolder, patch: { policy: { scoutEnabled: args.enabled } } });
      recordOperatorEvent(client.workspaceFolder, 'scout_enable', args.enabled ? 'Scouts enabled' : 'Scouts disabled', journalOptions);
      return await describeWatcher(client.workspaceFolder);
    }

    case 'operator_watcher_release_unknown': {
      if (args.confirm !== true) throw new OperatorToolError('VALIDATION_ERROR', 'confirm must be true');
      const item = await resolveTodo(client.workspaceFolder, text(args.todo_id));
      const expectedUpdatedAt = text(args.expected_updated_at);
      if (!expectedUpdatedAt) throw new OperatorToolError('VALIDATION_ERROR', 'expected_updated_at is required');
      const result = /** @type {any} */ (await releaseDoingWorkspaceWatcherTodoForOperator({
        dataDir: dataDir(),
        workspaceFolder: client.workspaceFolder,
        todoId: item.id,
        expectedUpdatedAt,
        confirmUnknownRelease: true,
        operatorMessage: text(args.message) || `external MCP client "${client.name}"`,
        idempotencyKey: `external:${client.id}:release:${item.id}:${expectedUpdatedAt}`,
      }));
      if (!result?.ok) {
        const why = result?.error?.message || result?.state?.reason || '';
        throw new OperatorToolError('CONFLICT', `Release refused: ${result?.outcome || 'unknown'}${why ? ` (${why})` : ''}`);
      }
      const saved = await resolveTodo(client.workspaceFolder, item.id);
      return { todo_id: item.id, outcome: result.outcome || 'released', status: /** @type {any} */ (saved).status || '' };
    }

    case 'operator_worktree_refresh': {
      assertOperatorLease({ workspaceFolder: client.workspaceFolder, sessionId: client.sessionId || client.id, clientId: client.id, clientName: client.name }, journalOptions);
      if (args.confirm !== true) throw new OperatorToolError('VALIDATION_ERROR', 'confirm must be true');
      const reason = text(args.reason);
      if (!reason) throw new OperatorToolError('VALIDATION_ERROR', 'reason is required');
      if (args.archive !== undefined && typeof args.archive !== 'boolean') throw new OperatorToolError('VALIDATION_ERROR', 'archive must be a boolean');
      const item = await resolveTodo(client.workspaceFolder, text(args.todo_id));
      const registryOptions = { dataDir: dataDir() };
      const record = getWorktreeRecord(item.id, registryOptions);
      if (!record) throw new OperatorToolError('NOT_FOUND', `Todo ${item.id} has no worktree record`);
      if (canonicalPath(record.workspaceFolder) !== canonicalPath(client.workspaceFolder)) {
        throw new OperatorToolError('NOT_FOUND', `The worktree record of ${item.id} belongs to another workspace`);
      }
      const cycles = getWorkspaceWatcherActiveCycles(getWorkspaceWatcher(client.workspaceFolder));
      if (cycles.some((cycle) => Array.isArray(cycle?.todoIds) && cycle.todoIds.includes(item.id))) {
        throw new OperatorToolError('CONFLICT', `An active Watcher cycle holds ${item.id}; wait for it to end first`);
      }
      const leafRecords = listWorktreeRecords(registryOptions).filter((row) => row.treeTodoId === item.id && isWorktreeRecordLive(row));
      if (leafRecords.length) {
        throw new OperatorToolError('CONFLICT', `Live leaf worktrees are branched from this tree worktree (${leafRecords.map((row) => row.todoId).join(', ')}); refresh those first`);
      }
      /** @type {Awaited<ReturnType<typeof discardWorktreeForRefresh>>} */
      let out;
      try {
        out = await discardWorktreeForRefresh({
          todoId: item.id,
          registryOptions,
          hasActiveAgent: buildWorktreeActiveAgentCheck(probeChatRunLiveness),
          archive: args.archive !== false,
          now: now(),
        });
      } catch (error) {
        if (error instanceof WorktreeError) throw new OperatorToolError('CONFLICT', `${error.code}: ${error.message}`);
        throw error;
      }
      const evidence = [
        out.archiveRef ? `archive ${out.archiveRef} (${out.branchHead.slice(0, 12)})` : '',
        out.patchPath ? `carry patch ${out.patchPath}` : '',
      ].filter(Boolean).join(', ') || 'work discarded without archive';
      const note = `Worktree ${out.worktreePath} (${out.branch}, base ${out.baseCommit.slice(0, 12)}) refreshed by external MCP client "${client.name}": ${evidence}. The next start creates a fresh worktree from HEAD. Reason: ${reason}`;
      try {
        const fresh = await resolveTodo(client.workspaceFolder, item.id);
        await updateTodo(dataDir(), client.workspaceFolder, item.id, {
          expectedUpdatedAt: fresh.updatedAt,
          appendChangelog: { kind: 'mcp-operator', text: note },
        });
      } catch {
        // The journal entry below still records the refresh.
      }
      recordOperatorEvent(client.workspaceFolder, 'worktree_refresh', note, journalOptions);
      return {
        todo_id: item.id,
        worktree_path: out.worktreePath,
        branch: out.branch,
        base_commit: out.baseCommit,
        branch_head: out.branchHead,
        archive_ref: out.archiveRef,
        patch_path: out.patchPath,
        removed_directory: out.removedDirectory,
        deleted_branch: out.deletedBranch,
        status: /** @type {any} */ (item).status || '',
        next_step: /** @type {any} */ (item).status === 'ready' ? '' : 'Set the leaf ready (todo_update) so the next cycle starts it on a fresh worktree.',
      };
    }

    case 'operator_plan_review_start': {
      const item = await resolveTodo(client.workspaceFolder, text(args.todo_id));
      const harness = text(args.harness);
      const key = text(args.idempotency_key);
      if (!harness) throw new OperatorToolError('VALIDATION_ERROR', 'harness is required');
      if (!key) throw new OperatorToolError('VALIDATION_ERROR', 'idempotency_key is required');
      if (!text(item.plan?.markdown)) {
        throw new OperatorToolError('CONFLICT', 'Todo has no plan to review; write the draft into the plan field first (todo_update patch.plan.markdown)');
      }
      const memoKey = `${client.id}:${key}`;
      const replay = planReviewStarts.get(memoKey);
      if (replay) return { ...replay, replayed: true };
      const cooperationMode = text(args.cooperation_mode);
      // Preflight: refuse before any coordinator chat exists when fewer than two
      // independent reviewers qualify, and make the block visible on the todo.
      const preflight = getBuiltinMcpRuntimeDeps().planReviewPreflight || runPlanReviewerPreflight;
      /** @type {any} */
      let availability;
      try {
        availability = await preflight({ workspaceFolder: client.workspaceFolder, coordinatorModel: text(args.model) });
      } catch {
        // An unreadable catalog must not block a review the coordinator may still run.
        availability = null;
      }
      // Fail open: only a conclusive (successful) selection may refuse or block.
      const preflightWarning = !availability || availability.satisfiable === null || availability.unknown
        ? 'reviewer_preflight_unavailable'
        : '';
      if (!preflightWarning && availability.satisfiable === false) {
        await blockTodoForInsufficientReviewers({
          dataDir: dataDir(),
          workspaceFolder: client.workspaceFolder,
          todoId: item.id,
          available: availability.available,
          required: availability.required,
        });
        return {
          todo_id: item.id,
          accepted: false,
          code: TODO_BLOCKED_REASON_INSUFFICIENT_REVIEWERS,
          available: availability.available,
          required: availability.required,
          reviewers: availability.reviewers || [],
          blocked_reason: TODO_BLOCKED_REASON_INSUFFICIENT_REVIEWERS,
        };
      }
      // The block this tool itself wrote makes the start refuse with
      // todo.blockedByTree (isTodoNodeBlocked reads blockedReason). Reviewers
      // qualify now, so lift it before the start instead of after.
      await clearInsufficientReviewersBlock({ dataDir: dataDir(), workspaceFolder: client.workspaceFolder, todoId: item.id });
      /** @type {any} */
      let started;
      try {
        started = await getBuiltinMcpRuntimeDeps().startTodoAgent({
          workspaceFolder: client.workspaceFolder,
          todoId: item.id,
          body: {
            mode: 'refine',
            model: text(args.model),
            agentTransport: harness,
            workspaceFolder: client.workspaceFolder,
            ...(cooperationMode ? { cooperationMode } : {}),
          },
        });
      } catch (error) {
        const failure = /** @type {any} */ (error);
        throw new OperatorToolError(
          failure?.status === 409 ? 'CONFLICT' : 'VALIDATION_ERROR',
          String(failure?.message || failure?.code || failure?.key || 'Plan review start failed'),
        );
      }
      const chat = started?.chat;
      const prompt = text(started?.initialPrompt);
      if (!chat?.id || !prompt) throw new OperatorToolError('CONFLICT', 'The plan review chat was not created');
      const run = await startChatRun({
        chatId: chat.id,
        prompt,
        mode: normalizeSdkMode(chat.sdkMode),
        requestId: `external:${client.id}:${key}`,
        displayText: buildAutomaticRunLabel('Plan review (operator)', [item?.title ? `todo: ${String(item.title)}` : '']),
        origin: { kind: 'operator', clientId: client.id, clientName: client.name },
      });
      await clearInsufficientReviewersBlock({ dataDir: dataDir(), workspaceFolder: client.workspaceFolder, todoId: item.id });
      const result = {
        todo_id: item.id,
        chat_id: chat.id,
        run_id: run.runId,
        accepted: run.accepted,
        model: text(chat.model),
        plan_reviewer_session_id: text(started.planReviewerSession?.id),
        ...(preflightWarning ? { warning: preflightWarning } : {}),
      };
      planReviewStarts.set(memoKey, result);
      return result;
    }

    case 'operator_todo_integrated': {
      assertOperatorLease({ workspaceFolder: client.workspaceFolder, sessionId: client.sessionId || client.id, clientId: client.id, clientName: client.name }, journalOptions);
      const action = text(args.action) || 'confirm';
      if (action !== 'confirm' && action !== 'no_code') throw new OperatorToolError('VALIDATION_ERROR', 'action must be confirm or no_code');
      const proofs = Array.isArray(args.proofs) ? args.proofs : null;
      if (proofs && action !== 'confirm') throw new OperatorToolError('VALIDATION_ERROR', 'proofs is supported only with action confirm');
      if (proofs && (text(args.commit) || text(args.repo_folder))) throw new OperatorToolError('VALIDATION_ERROR', 'Pass either commit (with optional repo_folder) or proofs, not both');
      if (proofs && (!proofs.length || proofs.length > TODO_INTEGRATION_MAX_REPO_PROOFS)) {
        throw new OperatorToolError('VALIDATION_ERROR', `proofs must hold 1 to ${TODO_INTEGRATION_MAX_REPO_PROOFS} entries`);
      }
      const repoProofs = proofs ? proofs.map((/** @type {any} */ row, /** @type {number} */ index) => {
        const repoFolder = text(row?.repo_folder);
        const commit = text(row?.commit);
        if (!repoFolder || !commit) throw new OperatorToolError('VALIDATION_ERROR', `proofs[${index}] needs repo_folder and commit`);
        return { repoFolder, commit };
      }) : null;
      if (action === 'confirm' && !repoProofs && !text(args.commit)) throw new OperatorToolError('VALIDATION_ERROR', 'commit is required');
      if (action === 'no_code' && !text(args.reason)) throw new OperatorToolError('VALIDATION_ERROR', 'reason is required for no_code');
      /** One id: resolve, write through the shared service and journal it like a single call. */
      const settle = async (/** @type {string} */ ref) => {
        const item = await resolveTodo(client.workspaceFolder, ref);
        const base = { workspaceFolder: client.workspaceFolder, dataDir: dataDir(), todoId: item.id, expectedUpdatedAt: item.updatedAt };
        const result = action === 'no_code'
          ? await markTodoIntegrationNoCode({ ...base, reason: text(args.reason) })
          : await confirmWorkspaceTodoIntegration({
            ...base,
            proof: repoProofs ? {} : { commit: text(args.commit), ...(text(args.repo_folder) ? { repoFolder: text(args.repo_folder) } : {}) },
            ...(repoProofs ? { proofs: repoProofs } : {}),
          });
        if (!result.ok || !result.item) throw new OperatorToolError('CONFLICT', `Integration refused: ${result.reason}${result.detail ? ` (${result.detail})` : ''}`);
        const settled = result.item;
        const repos = Array.isArray(settled.integration?.evidence?.repositories) ? settled.integration.evidence.repositories : [];
        recordOperatorEvent(client.workspaceFolder, 'integration', action === 'no_code'
          ? `No code changes for ${item.id}: ${text(args.reason).slice(0, 200)}`
          : repos.length
            ? `Confirmed ${item.id} in ${repos.map((/** @type {any} */ row) => `${row.folder || row.name}@${row.targetCommit}`).join(', ')}`
            : `Confirmed ${item.id} in ${settled.integration.evidence.targetCommit}`, journalOptions);
        return action === 'no_code'
          ? { todo_id: item.id, status: settled.status, no_code: true }
          : { todo_id: item.id, status: settled.status, evidence: settled.integration.evidence };
      };
      if (!Array.isArray(args.todo_ids)) return settle(text(args.todo_id));
      if (text(args.todo_id)) throw new OperatorToolError('VALIDATION_ERROR', 'Pass either todo_id or todo_ids, not both');
      const ids = [...new Set(args.todo_ids.map((/** @type {unknown} */ id) => text(id)).filter(Boolean))];
      if (!ids.length || ids.length > OPERATOR_INTEGRATED_BULK_MAX) {
        throw new OperatorToolError('VALIDATION_ERROR', `todo_ids must hold 1 to ${OPERATOR_INTEGRATED_BULK_MAX} ids`);
      }
      const results = [];
      // Sequential: each id takes the workspace integration lock path on its own.
      for (const ref of ids) {
        try {
          results.push({ ok: true, ...(await settle(ref)) });
        } catch (error) {
          if (!(error instanceof OperatorToolError)) throw error;
          results.push({ todo_id: ref, ok: false, code: error.code, message: error.message });
        }
      }
      const okCount = results.filter((row) => row.ok).length;
      return { action, ok_count: okCount, failed_count: results.length - okCount, results };
    }

    case 'operator_integrate_tree': {
      const item = await resolveTodo(client.workspaceFolder, text(args.todo_id));
      const harness = text(args.harness);
      const key = text(args.idempotency_key);
      if (!harness) throw new OperatorToolError('VALIDATION_ERROR', 'harness is required');
      if (!key) throw new OperatorToolError('VALIDATION_ERROR', 'idempotency_key is required');
      const memoKey = `${client.id}:${key}`;
      const replay = integrateTreeStarts.get(memoKey);
      if (replay) return { ...replay, replayed: true };
      const starter = getBuiltinMcpRuntimeDeps().startIntegrateBatch;
      if (typeof starter !== 'function') throw new OperatorToolError('UNAVAILABLE', 'Bulk integration is unavailable on this server');
      const started = await starter({
        workspaceFolder: client.workspaceFolder,
        body: { rootId: item.id, agentTransport: harness, model: text(args.model) },
      });
      const body = started?.body || {};
      if (!body.ok) {
        const reason = text(body.error) || 'failed';
        const detail = text(body.message);
        const skipped = Array.isArray(body.skipped)
          ? body.skipped.map((row) => ({ todo_id: text(row?.todoId), reason: text(row?.reason) })).filter((row) => row.todo_id || row.reason)
          : [];
        throw new OperatorToolError(
          started?.status === 409 ? 'CONFLICT' : started?.status === 404 ? 'NOT_FOUND' : 'VALIDATION_ERROR',
          `Integration refused: ${reason}${detail && detail !== reason ? ` (${detail})` : ''}${skipped.length ? `; skipped: ${JSON.stringify(skipped)}` : ''}`,
        );
      }
      const chat = body.chat;
      const prompt = text(body.initialPrompt);
      if (!chat?.id || !prompt) throw new OperatorToolError('CONFLICT', 'The integration chat was not created');
      const run = await startChatRun({
        chatId: chat.id,
        prompt,
        mode: normalizeSdkMode(chat.sdkMode),
        requestId: `external:${client.id}:${key}`,
        displayText: buildAutomaticRunLabel('Tree integration (operator)', [item?.title ? `todo: ${String(item.title)}` : '']),
        origin: { kind: 'operator', clientId: client.id, clientName: client.name },
      });
      const result = {
        todo_id: item.id,
        chat_id: chat.id,
        run_id: run.runId,
        accepted: run.accepted,
        model: text(chat.model),
        batch: describeBatch(body.batch),
      };
      integrateTreeStarts.set(memoKey, result);
      return result;
    }

    case 'operator_integrate_status': {
      const deps = getBuiltinMcpRuntimeDeps().integrateBatchDeps;
      const lock = getIntegrationLock({ dataDir: dataDir(), workspaceFolder: client.workspaceFolder });
      const batchId = text(args.batch_id);
      if (batchId) {
        const batch = readIntegrateBatch({ dataDir: dataDir(), batchId, deps });
        if (!batch || canonicalPath(batch.workspaceFolder) !== canonicalPath(client.workspaceFolder)) {
          throw new OperatorToolError('NOT_FOUND', 'Batch not found in this workspace');
        }
        return { batch: describeBatch(batch), lock };
      }
      const batches = listIntegrateBatches({ dataDir: dataDir(), workspaceFolder: client.workspaceFolder, deps });
      return { batches: batches.slice(0, 5).map(describeBatch), lock };
    }

    case 'operator_plan_approve': {
      const item = await resolveTodo(client.workspaceFolder, text(args.todo_id));
      const expectedUpdatedAt = text(args.expected_updated_at);
      if (!expectedUpdatedAt) throw new OperatorToolError('VALIDATION_ERROR', 'expected_updated_at is required');
      if (!text(item.plan?.markdown)) throw new OperatorToolError('CONFLICT', 'Todo has no plan to approve');
      // CAS first: a stale revision must not pass as a no-op replay.
      if (text(item.updatedAt) !== expectedUpdatedAt) {
        throw new OperatorToolError('CONFLICT', 'expected_updated_at does not match the current todo revision; re-read the todo');
      }
      if (args.ready_children !== undefined && typeof args.ready_children !== 'boolean') {
        throw new OperatorToolError('VALIDATION_ERROR', 'ready_children must be a boolean');
      }
      const readyChildren = args.ready_children === true;
      if (text(item.plan?.approvedAt)) {
        // An earlier approval may have left the children idle: ready_children
        // still opens them, so the container can start without a re-approval.
        const children = await openApprovedPlanChildren(client, item.id, { readyChildren, now });
        if (children.readied_children?.length) {
          const { scheduleWorkspaceWatcherAutopilot } = await import('../workspace-watcher-event-schedule.js');
          scheduleWorkspaceWatcherAutopilot({ workspaceFolder: client.workspaceFolder, dataDir: dataDir() });
        }
        return { todo_id: item.id, plan_approved_at: item.plan.approvedAt, already_approved: true, ...children };
      }
      const planReview = /** @type {{ plan?: { state?: string } }} */ (buildTodoReviewReadModel(item)).plan;
      if (planReview?.state === 'pending') {
        throw new OperatorToolError('CONFLICT', 'Plan review is still pending; wait for the reviewers first');
      }
      const approvedAt = new Date(now()).toISOString();
      const note = text(args.note);
      await updateTodo(dataDir(), client.workspaceFolder, item.id, {
        expectedUpdatedAt,
        plan: { approvedAt, approvedBy: { kind: 'mcp-operator', clientId: client.id, clientName: client.name } },
        appendChangelog: {
          kind: 'note',
          text: `[plan-approved] Plan approved by external MCP client "${client.name}" (${client.id.slice(0, 8)})${note ? `: ${note}` : ''}`,
        },
      });
      await afterTodoPlanWrite({ dataDir: dataDir(), workspaceFolder: client.workspaceFolder, todoId: item.id, markdownChanged: false });
      const children = await openApprovedPlanChildren(client, item.id, { readyChildren, now });
      const { scheduleWorkspaceWatcherAutopilot } = await import('../workspace-watcher-event-schedule.js');
      scheduleWorkspaceWatcherAutopilot({ workspaceFolder: client.workspaceFolder, dataDir: dataDir() });
      const saved = await resolveTodo(client.workspaceFolder, item.id);
      return { todo_id: item.id, plan_approved_at: saved.plan?.approvedAt || '', updated_at: saved.updatedAt || '', ...children };
    }

    case 'operator_scope_accept': {
      const item = await resolveTodo(client.workspaceFolder, text(args.todo_id));
      if (!parseScopeRequest(/** @type {{ body?: string }} */ (item).body)) throw new OperatorToolError('NOT_FOUND', 'Todo has no open scope request');
      const result = await acceptWorkspaceWatcherScopeRequest({
        dataDir: dataDir(),
        workspaceFolder: client.workspaceFolder,
        todoId: item.id,
        files: args.files,
        expectedUpdatedAt: text(args.expected_updated_at) || undefined,
        actor: `external MCP client "${client.name}" (${client.id.slice(0, 8)})`,
      });
      if ('code' in result) throw new OperatorToolError(result.code, result.message);
      broadcastWorkspaceWatcherChanged();
      const { scheduleWorkspaceWatcherAutopilot } = await import('../workspace-watcher-event-schedule.js');
      scheduleWorkspaceWatcherAutopilot({ workspaceFolder: client.workspaceFolder, dataDir: dataDir() });
      return { todo_id: item.id, accepted: result.accepted, remaining: result.remaining, status: result.status, updated_at: result.updatedAt };
    }

    default:
      throw new OperatorToolError('NOT_FOUND', `Unknown operator tool: ${name}`);
  }
}

/** Reserved client/session identity of the internal operator on the per-workspace operator lease. */
export const INTERNAL_OPERATOR_CLIENT_ID = 'operator_internal';

/**
 * Runs one operator tool on behalf of the INTERNAL operator. Only `operator_act`
 * calls it, after the catalog gate has checked the grant table and the never list;
 * the tool keeps every check of its own (lease, confirm, validators). The internal
 * identity takes the same per-workspace lease, so an external operator holding it
 * makes the call fail (the external `takeover=true` is the emergency override).
 *
 * @param {string} workspaceFolder
 * @param {string} name external operator tool name
 * @param {Record<string, unknown>} args
 * @param {{ signal?: AbortSignal, now?: () => number }} [options]
 * @returns {Promise<unknown>} the raw tool result; throws the tool error
 */
export async function runOperatorToolAsInternal(workspaceFolder, name, args, options = {}) {
  const client = /** @type {any} */ ({
    id: INTERNAL_OPERATOR_CLIENT_ID,
    name: 'internal operator',
    sessionId: INTERNAL_OPERATOR_CLIENT_ID,
    workspaceFolder,
    mode: 'operator',
  });
  return runTool(client, name, args || {}, options);
}

/**
 * @param {import('./mcp-external-clients.js').ExternalMcpClientInfo} client
 * @param {string} name
 * @param {Record<string, unknown>} args
 * @param {{ signal?: AbortSignal, now?: () => number }} [options]
 * @returns {Promise<{ content: { type: 'text', text: string }[], isError: boolean }>}
 */
export async function callExternalOperatorTool(client, name, args, options = {}) {
  if (client.mode !== 'operator') {
    return { content: [{ type: 'text', text: 'FORBIDDEN: operator tools need an operator-mode client token' }], isError: true };
  }
  // Second line of the desktop lock (the route refuses first): no operator tool runs, there is no read exception.
  if (isDesktopLocked()) {
    return { content: [{ type: 'text', text: `${DESKTOP_AGENT_ACTIVE}: an agent is controlling the desktop; retry after the control ends or is paused` }], isError: true };
  }
  try {
    const result = await runTool(client, name, args || {}, options);
    return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false };
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : 'ERROR';
    const message = err instanceof Error ? err.message : String(err);
    return { content: [{ type: 'text', text: `${code}: ${message}` }], isError: true };
  }
}
