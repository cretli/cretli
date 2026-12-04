/**
 * Builtin Cretli MCP Workspace Watcher tools (workspace of the calling chat).
 *
 * The stable, task-facing surface is the four `watcher_*` tools:
 *   - `watcher_status`      read-only: snapshot + durable state + recent decisions
 *   - `watcher_set`         operator config: mode / policy / pause / stop_reason
 *   - `watcher_report`      the cycle orchestrator reports its outcome (idempotent)
 *   - `watcher_claim_next`  atomic claim of the next ready todo (task-3 policy)
 *
 * `watcher_show` / `watcher_update` are the orchestrator control surface; legacy
 * `workspace_watcher_*` names stay registered as aliases on the same handlers.
 *
 * Authorization is the same "parent only" rule the delegation tools use: a chat
 * that is not a live cycle's orchestrator can never write watcher state while
 * cycles exist. The authorizing set is `activeCycles[].chatId`; the row's
 * `orchestratorChatId` is the "last known" owner and only authorizes an idle row
 * without live cycles. The human operator path for `off`/`observe`/`autopilot`
 * and policy stays the REST/UI settings surface. `watcher_report` keeps its soft
 * `not_orchestrator` answer so a foreign chat cannot close someone else's cycle,
 * and `watcher_claim_next` stays open to any chat in the workspace (a manual
 * agent taking the next todo).
 */

import { resolveCretliToolContext } from './tool-context.js';
import { requireClientMethod } from './client-scope.js';
import { mcpToolResult } from './result.js';
import { CretliMcpToolError, MCP_BUILTIN_ERROR_CODES } from './errors.js';
import { describePlanMarkdownOverflow } from '../../persist/todos-persist.js';
import { mcpBuiltinToolDescriptionCanonicalPrefix } from '../mcp-tool-names.js';
import { findStaleWorktreeFiles } from '../../integration/stale-worktree-diagnostic.js';
import {
  getWorkspaceWatcherActiveCycles,
  workspaceWatcherOrchestratorChatIds,
} from '../../persist/workspace-watchers-persist.js';
import { resolveDataPath } from '../../runtime-paths.js';
import { getBuiltinMcpRuntimeDeps } from './runtime-deps.js';
import { normalizeScopeRequestFiles } from '../../todo-parallel-scope.js';
import { getWorktreeRecord } from '../../persist/worktree-registry-persist.js';
import { consumeTargetMergeHumanSkip, hasAutomaticTargetMergePath } from '../../worktree-manager.js';
import { completeLeafTargetMerge } from '../../workspace-watcher-worktree.js';
import {
  acceptWorkspaceWatcherScopeRequest,
  isScopeRequestAutoAcceptable,
  normalizeWorkspaceWatcherBlockedReportCode,
  storeWorkspaceWatcherScopeRequest,
} from '../../workspace-watcher-cycle-close.js';

const SCOPE_REQUEST_SCHEMA = {
  type: 'object',
  description: 'With reason_code needs_rescope: the files the leaf needs beyond its "## Leaf scope". The server stores them as a proposal on the todo and holds the leaf until an operator accepts it (operator_scope_accept or the Todo panel).',
  properties: {
    files: { type: 'array', items: { type: 'string' }, description: 'Repo-relative paths or globs (max 50).' },
    reason: { type: 'string', description: 'Why the leaf needs them (max 500 chars).' },
  },
  required: ['files'],
};

export const DECISION_OPTION_PROPERTIES = {
  options: { type: 'array', items: { type: 'object' }, description: 'needs_human: 2–4 options {id (optional), label, effect, continuation (resume|defer|none: what choosing it does to the todo)}; missing/invalid options use a fallback and warning.' },
  recommended: { type: 'string', description: 'Recommended option id (default ids: option_1, option_2, …).' },
  blocker_key: { type: 'string', description: 'needs_human: stable key of the blocking problem. The same key on the same todos reuses one decision card across cycles until the todo scope changes.' },
  question: { type: 'string', description: 'needs_human: the concrete question shown as the card title.' },
  why: { type: 'string', description: 'One sentence justifying the recommendation.' },
};

const MODES = ['off', 'observe', 'autopilot'];
const ACTIONS = ['configure', 'tick', 'run_cycle', 'claim_next', 'recover_todo', 'release_unknown_todo', 'reset_plan_requests', 'reset_orchestrator_cooldown', 'record_findings', 'save_plan', 'report'];
const ORCHESTRATOR_ONLY_ACTIONS = new Set([
  'configure',
  'tick',
  'run_cycle',
  'reset_plan_requests',
  'reset_orchestrator_cooldown',
  'record_findings',
  'save_plan',
]);

const STOP_REASON_DESCRIPTION = 'Set a non-empty value to stop the watcher; empty clears it.';
const POLICY_DESCRIPTION = 'Partial policy patch; nested quietHours/orchestrator/worktree are merged. testQuarantine ([{ id, reason, fixTodoId?, expiresAt? }], max 50) replaces the whole list.';

/**
 * @param {Record<string, any>} view
 * @returns {string}
 */
export function formatWatcher(view) {
  const watcher = view?.watcher || {};
  const policy = watcher.policy || {};
  const cycles = getWorkspaceWatcherActiveCycles(watcher);
  const failures = watcher.failures && Object.keys(watcher.failures).length
    ? Object.entries(watcher.failures).map(([id, n]) => `${String(id).slice(0, 8)}=${n}`).join(' ')
    : '-';
  return [
    `# Workspace Watcher (${view?.workspaceFolder || ''})`,
    `mode: ${watcher.mode || 'off'}  enabled: ${watcher.enabled === true}  paused: ${watcher.paused === true}`,
    `stop_reason: ${watcher.stopReason || '-'}`,
    `cycles: ${watcher.cycleCount || 0} (today ${view?.guardrails?.usedToday ?? 0}/${view?.guardrails?.maxCyclesPerDay ?? 0})`,
    `last_tick: ${watcher.lastTickAt || '-'}  last_cycle: ${watcher.lastCycleAt || '-'}`,
    `backoff_until: ${watcher.backoffUntil || '-'}`,
    `active_cycles: ${cycles.length ? cycles.map((cycle) => `${String(/** @type {any} */ (cycle).cycleId || '').slice(0, 8)} chat=${String(/** @type {any} */ (cycle).chatId || '').slice(0, 8)} todo=${(/** @type {any} */ (cycle).todoIds || []).map((id) => String(id).slice(0, 8)).join(',')}`).join('; ') : '-'}`,
    `failures: ${failures}`,
    `reports: ${(watcher.reports || []).slice(-3).map((r) => `${String(r.cycleId || '').slice(0, 8)}=${r.outcome}${r.deferred ? '(deferred)' : ''}`).join(' ') || '-'}`,
    `previous_cycles: ${(watcher.cycleChats || []).slice(-3).map((c) => `${String(c.id || '').slice(0, 8)}:${c.outcome || '-'}`).join(' ') || '-'}`,
    `findings: tracked=${Object.keys(watcher.findings?.byTodo || {}).length}`,
    `scout: enabled=${watcher.policy?.scoutEnabled === true} last=${watcher.lastScoutAt || '-'} today=${watcher.scoutScans?.day && watcher.scoutScans.day === new Date().toISOString().slice(0, 10) ? (watcher.scoutScans?.count || 0) : 0}/${watcher.policy?.scoutMaxPerDay ?? 0} pending=${(watcher.pendingScoutFindings || []).filter((finding) => finding.status === 'pending').length}`,
    `plan_requests: ${Object.keys(watcher.planRequests || {}).length}`,
    `policy: maxParallel=${policy.maxParallel} maxParallelCeiling=${policy.maxParallelCeiling ?? 5} maxParallelWorktree=${policy.maxParallelWorktree ?? 0} maxParallelProject=${policy.maxParallelProject ?? 0} scoutMaxParallel=${policy.scoutMaxParallel ?? 1} maxCyclesPerDay=${policy.maxCyclesPerDay} maxConsecutiveFailures=${policy.maxConsecutiveFailures} maxSameFindings=${policy.maxSameFindings}`,
    `requirePlanApproval=${policy.requirePlanApproval} allowedHarnesses=${(policy.allowedHarnesses || []).join(',') || '(any)'} testQuarantine=${Array.isArray(policy.testQuarantine) ? policy.testQuarantine.length : 0}`,
    `quietHours=${policy.quietHours?.start || '-'}..${policy.quietHours?.end || '-'}  orchestrator=${policy.orchestrator?.harness || '(pick)'}${policy.orchestrator?.model ? `:${policy.orchestrator.model}` : ''}`,
    `snapshot: ready=${view?.snapshot?.readyTodoCount ?? 0} active=${view?.snapshot?.activeAgentCount ?? 0} worktree=${view?.snapshot?.worktreeAgentCount ?? 0} project=${view?.snapshot?.projectAgentCount ?? 0} scout=${view?.snapshot?.scoutAgentCount ?? 0} unknown=${view?.snapshot?.unknownAgentCount ?? 0}`,
    `schedule: running=${view?.schedule?.running ?? 0} worktree=${view?.schedule?.worktreeRunning ?? 0} project=${view?.schedule?.projectRunning ?? 0} blocked=${view?.schedule?.blockedReason || '-'}`,
    `guardrail: ${view?.guardrails?.kind || '-'} (${view?.guardrails?.reason || '-'})`,
    `recent_decisions: ${(watcher.decisions || []).slice(-5).map((d) => {
      const selection = d.modelSelection;
      // `integration_failure_limit` carries the leaf and cause behind the block.
      const failure = d.integrationFailure;
      const failureText = failure ? ` [leaf=${String(failure.todoId || '-').slice(0, 8)}; cause=${failure.cause || '-'}; failures=${failure.count ?? 0}]` : '';
      if (!selection) return `${d.kind}/${d.reason}${failureText}`;
      const selected = selection.selected || {};
      const alternatives = (selection.candidates || []).slice(0, 4).map((candidate) => (
        `${candidate.rank}:${candidate.harness}/${candidate.model}=${candidate.score ?? '?'}`
      )).join(',');
      const excluded = (selection.excludedHarnesses || []).map((row) => `${row.harness}:${row.reason}`).join(',');
      return `${d.kind}/${d.reason} [selected=${selected.harness}/${selected.model}; favorite=${selected.favorite}; candidates=${alternatives || '-'}; excluded=${excluded || '-'}]`;
    }).join(' | ') || '-'}`,
  ].join('\n');
}

const MCP_VIEW_RECENT = 6;
const MCP_VIEW_LIST_CAP = 25;
const MCP_VIEW_TEXT_CAP = 240;

/**
 * @param {unknown} list
 * @param {number} limit
 * @returns {any[]}
 */
function lastItems(list, limit) {
  return Array.isArray(list) ? list.slice(-limit) : [];
}

/**
 * @param {unknown} value
 * @returns {unknown}
 */
function clipText(value) {
  return typeof value === 'string' && value.length > MCP_VIEW_TEXT_CAP ? `${value.slice(0, MCP_VIEW_TEXT_CAP)}…` : value;
}

/**
 * @param {Record<string, any>} row
 * @param {string[]} keys
 * @returns {Record<string, any>}
 */
function clipFields(row, keys) {
  if (!row || typeof row !== 'object') return row;
  /** @type {Record<string, any>} */
  const out = { ...row };
  for (const key of keys) if (key in out) out[key] = clipText(out[key]);
  return out;
}

/**
 * The Watcher view trimmed for MCP structured results. The full view carries
 * ready leaves with bodies, review findings, every doing/blocked todo and long
 * decision/report lists (over 250k characters with a few dozen ready todos),
 * which overflows the tool-result budget of agent harnesses (Claude Code caps
 * MCP output near 25k tokens), so the orchestrator never sees the answer.
 * Leaves keep identity fields only (bodies come from `todo_show`), doing states
 * keep the rows that need attention (parents aggregating children are counted),
 * id lists are capped and history lists keep the newest, clipped entries.
 *
 * @param {Record<string, any> | null | undefined} view
 * @returns {Record<string, any> | null | undefined}
 */
export function compactWatcherViewForMcp(view) {
  if (!view || typeof view !== 'object') return view;
  /** @type {Record<string, any>} */
  const out = { ...view, compact: true };
  const watcher = view.watcher && typeof view.watcher === 'object' ? view.watcher : null;
  if (watcher) {
    // `activeScoutScan` mirrors `activeScoutScans[0]` for older readers.
    const { findings, scoutFindingDecisions, scoutFindingDecisionIndex: _index, activeScoutScan: _scan, ...rest } = watcher;
    out.watcher = {
      ...rest,
      decisions: lastItems(watcher.decisions, MCP_VIEW_RECENT).map((row) => ({
        at: row?.at,
        kind: row?.kind,
        reason: clipText(row?.reason),
        todoId: row?.todoId,
        ...(row?.integrationFailure ? { integrationFailure: row.integrationFailure } : {}),
      })),
      reports: lastItems(watcher.reports, 3).map((row) => clipFields(row, ['message'])),
      cycleChats: lastItems(watcher.cycleChats, 3),
      findingsCount: findings && typeof findings === 'object' ? Object.keys(findings).length : 0,
      scoutFindingDecisionsCount: Array.isArray(scoutFindingDecisions) ? scoutFindingDecisions.length : 0,
    };
  }
  const snapshot = view.snapshot && typeof view.snapshot === 'object' ? view.snapshot : null;
  if (snapshot) {
    const { readyTodoIds: _ready, doingTodoIds, blockedTodoIds, doingStates, readyLeaves, ...rest } = snapshot;
    const states = Array.isArray(doingStates) ? doingStates : [];
    const attention = states.filter((row) => row?.state !== 'dependency');
    out.snapshot = {
      ...rest,
      readyLeaves: Array.isArray(readyLeaves)
        ? readyLeaves.slice(0, MCP_VIEW_LIST_CAP).map((leaf) => ({
          id: leaf?.id,
          title: clipText(leaf?.title),
          parentId: leaf?.parentId,
          siblingIndex: leaf?.siblingIndex,
        }))
        : readyLeaves,
      readyLeavesCount: Array.isArray(readyLeaves) ? readyLeaves.length : 0,
      doingCount: Array.isArray(doingTodoIds) ? doingTodoIds.length : states.length,
      doingStates: attention.slice(0, MCP_VIEW_LIST_CAP).map((row) => ({
        todoId: row?.todoId,
        state: row?.state,
        reason: row?.reason,
        chatId: row?.chatId,
        delegationId: row?.delegationId,
      })),
      doingDependencyCount: states.length - attention.length,
      blockedTodoIds: Array.isArray(blockedTodoIds) ? blockedTodoIds.slice(0, MCP_VIEW_LIST_CAP) : blockedTodoIds,
      blockedTodoIdsCount: Array.isArray(blockedTodoIds) ? blockedTodoIds.length : 0,
      recentErrors: lastItems(snapshot.recentErrors, 5).map((row) => clipFields(row, ['error', 'message'])),
    };
  }
  return out;
}

export const WATCHER_SUMMARY_DECISIONS = 10;
const WATCHER_VIEW_MODES = Object.freeze(['summary', 'compact', 'full']);

/**
 * Smallest useful Watcher view (default of `watcher_show`): cycles, ready
 * leaves, the last 10 decisions and the todos currently in `blocked_backoff`.
 * Scalar watcher fields and `policy` are kept; every other map/list is
 * replaced by a `<key>Count`, so the size stays bounded on large workspaces.
 *
 * @param {Record<string, any> | null | undefined} view
 * @param {number} [nowMs]
 * @returns {Record<string, any> | null | undefined}
 */
export function summarizeWatcherViewForMcp(view, nowMs = Date.now()) {
  if (!view || typeof view !== 'object') return view;
  const compact = /** @type {Record<string, any>} */ (compactWatcherViewForMcp(view));
  const source = view.watcher && typeof view.watcher === 'object' ? view.watcher : {};
  /** @type {Record<string, any>} */
  const watcher = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) watcher[key] = value;
    else if (key === 'policy' || key === 'activeCycles') watcher[key] = value;
    else if (Array.isArray(value)) watcher[`${key}Count`] = value.length;
    else if (typeof value === 'object') watcher[`${key}Count`] = Object.keys(value).length;
  }
  const backoff = source.blockedBackoff && typeof source.blockedBackoff === 'object' ? source.blockedBackoff : {};
  const activeBackoff = Object.entries(backoff)
    .filter(([, row]) => Date.parse(String(/** @type {any} */ (row)?.until || '')) > nowMs)
    .map(([todoId, row]) => ({ todoId, count: /** @type {any} */ (row)?.count, until: /** @type {any} */ (row)?.until }));
  const { readyLeaves, readyLeavesCount, doingStates, doingCount, doingDependencyCount, readyTodoCount, recentErrors } = compact.snapshot || {};
  const snapshotCounts = Object.fromEntries(Object.entries(view.snapshot || {}).filter(([, value]) => typeof value === 'number'));
  return {
    workspaceFolder: view.workspaceFolder,
    compact: true,
    summary: true,
    watcher: {
      ...watcher,
      decisions: lastItems(source.decisions, WATCHER_SUMMARY_DECISIONS).map((row) => ({
        at: row?.at,
        kind: row?.kind,
        reason: clipText(row?.reason),
        todoId: row?.todoId,
        ...(row?.integrationFailure ? { integrationFailure: row.integrationFailure } : {}),
      })),
      blocked_backoff: activeBackoff.slice(0, MCP_VIEW_LIST_CAP),
      blocked_backoff_count: activeBackoff.length,
    },
    snapshot: { ...snapshotCounts, readyTodoCount, readyLeaves, readyLeavesCount, doingStates, doingCount, doingDependencyCount, recentErrors },
    guardrails: view.guardrails,
    schedule: view.schedule,
  };
}

/**
 * Read the snapshot without performing an action. `view`: `summary`
 * (default), `compact` (previous default: more lists) or `full` (raw view).
 *
 * @param {Record<string, any>} args
 * @param {{ client: Record<string, any>, session: Record<string, any> }} env
 */
async function watcherStatusHandler(args, { client, session }) {
  requireClientMethod(client, 'workspaceWatcherShow');
  const ctx = resolveCretliToolContext(session);
  const mode = String(args?.view || 'summary').trim().toLowerCase();
  if (!WATCHER_VIEW_MODES.includes(mode)) {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, `view must be one of ${WATCHER_VIEW_MODES.join(', ')}`);
  }
  const view = await client.workspaceWatcherShow({ workspaceFolder: ctx.workspaceFolder });
  const structured = mode === 'full' ? view : mode === 'compact' ? compactWatcherViewForMcp(view) : summarizeWatcherViewForMcp(view);
  return mcpToolResult(formatWatcher(view), structured);
}

/**
 * The orchestrator chat owns watcher state writes for its workspace. The
 * operator (human) path is REST/UI, which does not pass through this check.
 *
 * @param {Record<string, any>} client
 * @param {{ chatId: string, workspaceFolder: string }} ctx
 */
async function requireWorkspaceOrchestrator(client, ctx) {
  const view = await client.workspaceWatcherShow({ workspaceFolder: ctx.workspaceFolder });
  const watcher = view?.watcher || {};
  // Live cycles own the row: `orchestratorChatId` is only the idle "last known"
  // owner and is deliberately ignored while any slot is live, so a closed or
  // replaced orchestrator cannot drive a sibling cycle.
  const owners = new Set(workspaceWatcherOrchestratorChatIds(watcher));
  const caller = String(ctx.chatId || '').trim();
  if (!caller || !owners.has(caller)) {
    throw new CretliMcpToolError(
      MCP_BUILTIN_ERROR_CODES.OUT_OF_SCOPE,
      'Only the workspace orchestrator chat may change the Workspace Watcher state. Operator changes: Settings \u2192 Workspace Watcher, or an external MCP client in operator mode (operator_watcher_mode / operator_watcher_policy).',
    );
  }
  return view;
}

/**
 * Record the scope proposal of a `needs_rescope` report on the todo BEFORE the
 * report closes the cycle, so the close sees the open proposal and holds the
 * leaf. Only the live cycle's orchestrator may attach one; anything else is
 * left to the report itself to refuse (`not_orchestrator`). Never throws: a
 * failed proposal write must not lose the report.
 *
 * @param {Record<string, any>} args
 * @param {Record<string, any>} client
 * @param {{ chatId: string, workspaceFolder: string }} ctx
 * @returns {Promise<{ todoId: string, files: string[], dataDir: string } | null>}
 */
async function storeReportedScopeRequest(args, client, ctx) {
  const request = args?.scope_request ?? args?.scopeRequest;
  if (!request || typeof request !== 'object') return null;
  if (String(args?.outcome || '').trim().toLowerCase() !== 'blocked') return null;
  if (normalizeWorkspaceWatcherBlockedReportCode(args?.reason_code ?? args?.reasonCode) !== 'needs_rescope') return null;
  const files = normalizeScopeRequestFiles(request.files);
  if (!files.length) return null;
  try {
    const view = await client.workspaceWatcherShow({ workspaceFolder: ctx.workspaceFolder });
    const caller = String(ctx.chatId || '').trim();
    const cycle = getWorkspaceWatcherActiveCycles(view?.watcher || {}).find((entry) => String(entry.chatId || '') === caller);
    if (!cycle) return null;
    const requested = Array.isArray(args?.todo_ids) ? String(args.todo_ids[0] || '').trim() : '';
    const cycleTodoIds = (cycle.todoIds || []).map(String);
    const todoId = requested && cycleTodoIds.includes(requested) ? requested : cycleTodoIds[0] || '';
    if (!todoId) return null;
    const dataDir = String(getBuiltinMcpRuntimeDeps().dataDir || '').trim() || resolveDataPath();
    const stored = await storeWorkspaceWatcherScopeRequest({
      dataDir, workspaceFolder: ctx.workspaceFolder, todoId, files, reason: request.reason ?? args?.summary ?? args?.message,
    });
    return stored.stored ? { todoId, files: stored.files, dataDir } : null;
  } catch {
    return null;
  }
}

/** Report text that is about merging/rebasing the target or a merge conflict. */
const MERGE_CONFLICT_TEXT = /\b(?:merg(?:e|ed|es|ing|u|a|em)?\b|conflict|rebas|cherry-pick|konflikt|koliz|scal(?:i[ćc]|eni|ani|a[ćc]))/iu;

/**
 * Leaf worktrees of the caller's live cycle (only those the server can merge
 * into itself). Never throws.
 *
 * @param {Record<string, any>} args
 * @param {Record<string, any>} client
 * @param {{ chatId: string, workspaceFolder: string }} ctx
 * @param {string} dataDir
 * @returns {Promise<string[]>}
 */
async function listReportedLeafWorktreeIds(args, client, ctx, dataDir) {
  try {
    const view = await client.workspaceWatcherShow({ workspaceFolder: ctx.workspaceFolder });
    const caller = String(ctx.chatId || '').trim();
    const cycle = getWorkspaceWatcherActiveCycles(view?.watcher || {}).find((entry) => String(entry.chatId || '') === caller);
    if (!cycle) return [];
    const cycleIds = (cycle.todoIds || []).map(String);
    const requested = Array.isArray(args?.todo_ids) ? args.todo_ids.map(String).filter((id) => cycleIds.includes(id)) : [];
    return (requested.length ? requested : cycleIds)
      .filter((id) => getWorktreeRecord(id, { dataDir })?.creationState === 'ready');
  } catch {
    return [];
  }
}

/**
 * Target merges in leaf worktrees are the server's job, never a human's:
 *   - a `success` report first concludes a server-started merge; it is refused
 *     while conflict markers remain (a fix must resolve them by editing);
 *   - a `needs_human` report about merging/conflicts while the server can take
 *     the target in itself is turned into a plain `blocked` (no decision card),
 *     so the next cycle runs the automatic merge. Bounded per worktree by
 *     TARGET_MERGE_HUMAN_SKIP_LIMIT so an unresolvable merge still reaches a human.
 *
 * @param {Record<string, any>} args
 * @param {Record<string, any>} client
 * @param {{ chatId: string, workspaceFolder: string }} ctx
 * @returns {Promise<Record<string, any>>}
 */
async function guardReportedTargetMerge(args, client, ctx) {
  const outcome = String(args?.outcome || '').trim().toLowerCase();
  const needsHuman = outcome === 'blocked'
    && normalizeWorkspaceWatcherBlockedReportCode(args?.reason_code ?? args?.reasonCode) === 'needs_human';
  if (outcome !== 'success' && !needsHuman) return args;
  const dataDir = String(getBuiltinMcpRuntimeDeps().dataDir || '').trim() || resolveDataPath();
  if (needsHuman) {
    const text = [args?.message, args?.summary, args?.question, args?.blocker_key ?? args?.blockerKey, args?.why,
      ...(Array.isArray(args?.options) ? args.options.flatMap((option) => [option?.label, option?.effect]) : [])]
      .map((part) => String(part ?? '')).join(' ');
    if (!MERGE_CONFLICT_TEXT.test(text)) return args;
  }
  const todoIds = await listReportedLeafWorktreeIds(args, client, ctx, dataDir);
  for (const todoId of todoIds) {
    const record = getWorktreeRecord(todoId, { dataDir });
    if (outcome === 'success') {
      if (!record?.pendingTargetMerge) continue;
      const done = await completeLeafTargetMerge({ todoId, workspaceFolder: ctx.workspaceFolder, dataDir });
      if (done.action === 'unresolved') {
        throw new CretliMcpToolError(
          MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
          `Cannot report "success": the server-started merge of the target in the worktree of ${todoId} still has conflict markers in ${(done.files || []).slice(0, 20).join(', ')}. Start a "fix" delegation that resolves them by editing (no git commands), review again, then report.`,
          { reason: 'target_merge_unresolved', todo_id: todoId, files: done.files || [] },
        );
      }
      continue;
    }
    if (!(await hasAutomaticTargetMergePath(record).catch(() => false))) continue;
    if (!consumeTargetMergeHumanSkip({ todoId, registryOptions: { dataDir } })) continue;
    const message = String(args?.message ?? args?.summary ?? '').trim();
    return {
      ...args,
      reason_code: undefined,
      reasonCode: undefined,
      options: undefined,
      recommended: undefined,
      why: undefined,
      question: undefined,
      blocker_key: undefined,
      blockerKey: undefined,
      summary: undefined,
      message: `[server: needs_human dropped — the next cycle merges the target into the worktree itself; a fix resolves the markers] ${message}`.trim(),
    };
  }
  return args;
}

/**
 * Integration policy keys an agent may not write: `postIntegrateCommand` runs
 * workspace code inside every automatic integration, `generatedPaths` can drop
 * every leaf edit, and the changelog `target` / `fragmentsDir` choose where the
 * integrator writes and deletes. Agents may still set `commitMessage` and turn
 * the changelog on or off.
 *
 * @param {unknown} policy
 * @returns {string[]}
 */
export function listOperatorOnlyIntegrationKeys(policy) {
  const integration = policy && typeof policy === 'object' ? /** @type {Record<string, any>} */ (policy).integration : null;
  if (!integration || typeof integration !== 'object') return [];
  const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  const keys = ['postIntegrateCommand', 'generatedPaths'].filter((key) => has(integration, key)).map((key) => `policy.integration.${key}`);
  const changelog = integration.changelog;
  if (changelog && typeof changelog === 'object') {
    for (const key of ['target', 'fragmentsDir']) if (has(changelog, key)) keys.push(`policy.integration.changelog.${key}`);
  }
  return keys;
}

/**
 * Shared runner for every mutating watcher tool. Validation always runs before
 * the authorization check so an invalid mode/policy is a validation error no
 * matter who calls it.
 *
 * @param {Record<string, any>} args
 * @param {{ client: Record<string, any>, session: Record<string, any> }} env
 * @param {string} label
 */
async function runWatcherUpdate(args, { client, session }, label = 'watcher_update') {
  requireClientMethod(client, 'workspaceWatcherUpdate');
  const ctx = resolveCretliToolContext(session);
  const action = String(args?.action || 'configure').trim().toLowerCase();
  if (!ACTIONS.includes(action)) {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, `action must be one of: ${ACTIONS.join(', ')}`);
  }
  if (args?.mode != null && !MODES.includes(String(args.mode))) {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, `mode must be one of: ${MODES.join(', ')}`);
  }
  if (args?.outcome != null && action === 'report') {
    const outcome = String(args.outcome).trim().toLowerCase();
    if (!['success', 'blocked', 'failure'].includes(outcome)) {
      throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'outcome must be one of: success, blocked, failure');
    }
  }
  if (action === 'save_plan') {
    // Reject instead of letting the persistence layer cut the plan silently.
    const overflow = describePlanMarkdownOverflow(args?.plan_markdown);
    if (overflow.tooLong) {
      throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, overflow.message, {
        field: 'plan_markdown', length: overflow.length, max_plan_len: overflow.max_plan_len,
      });
    }
  }
  const operatorOnly = listOperatorOnlyIntegrationKeys(args?.policy);
  if (operatorOnly.length) {
    throw new CretliMcpToolError(
      MCP_BUILTIN_ERROR_CODES.OUT_OF_SCOPE,
      `${operatorOnly.join(', ')} can only be set by the operator (Settings → Workspace Watcher or an external MCP client in operator mode).`,
    );
  }
  if (ORCHESTRATOR_ONLY_ACTIONS.has(action)) {
    await requireWorkspaceOrchestrator(client, ctx);
  }
  const callerChatId = String(ctx.chatId || '').trim();
  let claimedByChatId = callerChatId;
  if (action === 'claim_next') {
    const requestedClaimChatId = String(args?.claimed_by_chat_id || '').trim();
    claimedByChatId = requestedClaimChatId || callerChatId;
    if (requestedClaimChatId && requestedClaimChatId !== callerChatId) {
      await requireWorkspaceOrchestrator(client, ctx);
    }
  }
  if (action === 'recover_todo') {
    const todoId = String(args?.todo_id || args?.todoId || '').trim();
    const expectedUpdatedAt = String(args?.expected_updated_at || args?.expectedUpdatedAt || '').trim();
    if (!todoId || !expectedUpdatedAt) {
      throw new CretliMcpToolError(
        MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
        'recover_todo requires todo_id and expected_updated_at',
      );
    }
  }
  if (action === 'release_unknown_todo') {
    const todoId = String(args?.todo_id || args?.todoId || '').trim();
    const expectedUpdatedAt = String(args?.expected_updated_at || args?.expectedUpdatedAt || '').trim();
    const confirmed = args?.confirm_unknown_release === true || args?.confirmUnknownRelease === true || args?.confirm === true;
    if (!todoId || !expectedUpdatedAt) {
      throw new CretliMcpToolError(
        MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
        'release_unknown_todo requires todo_id and expected_updated_at',
      );
    }
    if (!confirmed) {
      throw new CretliMcpToolError(
        MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
        'release_unknown_todo requires confirm_unknown_release',
      );
    }
  }
  if (action === 'report') args = await guardReportedTargetMerge(args, client, ctx);
  const scopeRequest = action === 'report' ? await storeReportedScopeRequest(args, client, ctx) : null;
  const result = await client.workspaceWatcherUpdate({
    workspaceFolder: ctx.workspaceFolder,
    action,
    mode: args?.mode,
    enabled: args?.enabled,
    paused: args?.paused,
    stopReason: args?.stop_reason,
    policy: args?.policy,
    claimedByChatId,
    ttlMs: args?.ttl_ms,
    todoId: args?.todo_id,
    harness: args?.harness,
    model: args?.model,
    findingsHash: args?.findings_hash,
    findingsText: args?.findings_text,
    expectedUpdatedAt: args?.expected_updated_at,
    planMarkdown: args?.plan_markdown,
    outcome: args?.outcome,
    todoIds: args?.todo_ids,
    cycleId: args?.cycle_id,
    reportId: args?.report_id || args?.idempotency_key,
    idempotencyKey: args?.idempotency_key || args?.idempotencyKey,
    message: args?.message ?? args?.summary,
    reasonCode: args?.reason_code ?? args?.reasonCode,
    reasonDate: args?.reason_date ?? args?.reasonDate,
    options: args?.options, recommended: args?.recommended, why: args?.why,
    blockerKey: args?.blocker_key ?? args?.blockerKey, question: args?.question,
    confirmUnknownRelease: args?.confirm_unknown_release === true
      || args?.confirmUnknownRelease === true
      || args?.confirm === true,
    confirm: args?.confirm === true,
    operatorMessage: args?.operator_message || args?.operatorMessage,
    sourceChatId: ctx.chatId || undefined,
  });
  if (scopeRequest && result?.ok !== false && !result?.deferred) {
    result.scopeRequest = { todoId: scopeRequest.todoId, files: scopeRequest.files, autoAccepted: false };
    if (isScopeRequestAutoAcceptable(scopeRequest.files)) {
      const accepted = await acceptWorkspaceWatcherScopeRequest({
        dataDir: scopeRequest.dataDir, workspaceFolder: ctx.workspaceFolder, todoId: scopeRequest.todoId, actor: 'policy (allowlist config)',
      }).catch(() => ({ ok: false }));
      result.scopeRequest.autoAccepted = accepted.ok === true;
    }
  }
  const view = result?.view ? formatWatcher(result.view) : '';
  const headline = result?.message || `${label}: ${action} ok`;
  const structured = result?.view ? { ...result, view: compactWatcherViewForMcp(result.view) } : result;
  return mcpToolResult([headline, result?.warning, view].filter(Boolean).join('\n\n'), structured);
}

const SCOUT_ACTIONS = ['list', 'accept', 'reject', 'submit'];

/**
 * @param {Record<string, any>} result
 * @returns {string}
 */
function formatScoutFindings(result) {
  const findings = Array.isArray(result?.findings) ? result.findings : [];
  const pending = findings.filter((finding) => finding.status === 'pending').length;
  const accepted = findings.filter((finding) => finding.status === 'accepted').length;
  const rejected = findings.filter((finding) => finding.status === 'rejected').length;
  const lines = [
    `# Scout findings (${result?.workspaceFolder || ''}) action=${result?.action || 'list'}`,
    `pending=${pending} accepted=${accepted} rejected=${rejected} total=${findings.length}`,
  ];
  if (Number.isFinite(result?.added)) lines.push(`added=${result.added}`);
  if (Array.isArray(result?.createdTodos) && result.createdTodos.length) {
    lines.push(`created_todos=${result.createdTodos.map((todo) => String(todo.id || '').slice(0, 8)).join(',')}`);
  }
  for (const finding of findings) {
    const id = String(finding.id || '').slice(0, 8);
    const files = Array.isArray(finding.files) && finding.files.length ? ` files=${finding.files.join(',')}` : '';
    const todo = finding.todoId ? ` todo=${String(finding.todoId).slice(0, 8)}` : '';
    lines.push(`- ${id} [${finding.category}] (${finding.status}) ${finding.title}${files}${todo}`);
  }
  if (findings.length === 0) lines.push('- (none)');
  return lines.join('\n');
}

/**
 * List, accept, reject or submit Scout proposals. Accept/reject is the user
 * decision; `submit` is what a Scout scan itself calls. Scout never creates a
 * todo unless `policy.scoutAutoCreate` is true and the finding is accepted.
 * That todo is an `idea` with an unapproved plan draft.
 *
 * @param {Record<string, any>} args
 * @param {{ client: Record<string, any>, session: Record<string, any> }} env
 */
async function watcherScoutFindingsHandler(args, { client, session }) {
  requireClientMethod(client, 'workspaceWatcherScout');
  const ctx = resolveCretliToolContext(session);
  const action = String(args?.action || 'list').trim().toLowerCase() || 'list';
  if (!SCOUT_ACTIONS.includes(action)) {
    throw new CretliMcpToolError(
      MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
      `action must be one of: ${SCOUT_ACTIONS.join(', ')}`,
    );
  }
  const result = await client.workspaceWatcherScout({
    workspaceFolder: ctx.workspaceFolder,
    action,
    ids: args?.ids,
    id: args?.id,
    findings: args?.findings,
    text: args?.text,
    status: args?.status,
    category: args?.category,
    scoutId: args?.scout_id || args?.scoutId,
    max: args?.max,
    sourceChatId: ctx.chatId,
    scanId: args?.scan_id || args?.scanId,
    scoutSubmitToken: args?.submit_token || args?.submitToken,
  });
  return mcpToolResult(formatScoutFindings(result), result);
}

const SCOUT_PROFILE_ACTIONS = ['list', 'get', 'create', 'update', 'duplicate', 'archive', 'preview', 'history', 'run', 'templates', 'from_template', 'restore_preview', 'restore'];
/** Actions that address one existing profile and therefore need `scout_id`. */
const SCOUT_PROFILE_ID_ACTIONS = new Set(['get', 'update', 'duplicate', 'archive', 'preview', 'run', 'restore_preview', 'restore']);

/**
 * @param {Record<string, any>} result
 * @returns {string}
 */
function formatScoutProfiles(result) {
  const rows = Array.isArray(result?.profiles)
    ? result.profiles
    : (result?.profile ? [result.profile] : []);
  const templateRows = Array.isArray(result?.templates) ? result.templates : [];
  const lines = [
    `# Scout profiles (${result?.workspaceFolder || ''}) count=${rows.length}`,
  ];
  for (const profile of rows) {
    const state = profile?.archivedAt ? 'archived' : `enabled=${profile?.enabled === true}`;
    lines.push(`- ${String(profile?.id || '').slice(0, 8)} rev=${profile?.revision} ${state} ${profile?.name || ''}`);
  }
  if (rows.length === 0) lines.push('- (none)');
  if (templateRows.length) {
    lines.push(`templates: ${templateRows.map((template) => `${template.id}@${template.version}`).join(', ')}`);
  }
  if (result?.prompt) {
    const blockers = Array.isArray(result.blockers) && result.blockers.length
      ? result.blockers.map((blocker) => blocker.code).join(',')
      : '-';
    lines.push(`preview: matched_files=${(result.matchedFiles || []).length} blockers=${blockers} model_started=${result.modelStarted === true}`);
  }
  if (Array.isArray(result?.diff)) {
    lines.push(`restore diff: ${result.diff.length} field(s)${result.templateId ? ` from ${result.templateId}@${result.templateVersion}` : ''}`);
  }
  if (Array.isArray(result?.history)) lines.push(`history: ${result.history.length}`);
  return lines.join('\n');
}

/**
 * Scout profile configuration: list/get/create/update/duplicate/archive/
 * preview/history. Mutations are validated here before the client call so a
 * malformed action or payload is a validation error for every caller. The scan
 * agent itself never gets the mutating actions (its read-only policy allows only
 * `scout_findings` list/submit).
 *
 * @param {Record<string, any>} args
 * @param {{ client: Record<string, any>, session: Record<string, any> }} env
 */
async function watcherScoutProfilesHandler(args, { client, session }) {
  requireClientMethod(client, 'workspaceWatcherScoutProfiles');
  const action = String(args?.action || 'list').trim().toLowerCase() || 'list';
  if (!SCOUT_PROFILE_ACTIONS.includes(action)) {
    throw new CretliMcpToolError(
      MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
      `action must be one of: ${SCOUT_PROFILE_ACTIONS.join(', ')}`,
    );
  }
  const scoutId = String(args?.scout_id || args?.scoutId || args?.id || '').trim();
  if (SCOUT_PROFILE_ID_ACTIONS.has(action) && !scoutId) {
    throw new CretliMcpToolError(
      MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
      `scout_id is required for ${action}`,
    );
  }
  if (action === 'create' && (!args?.profile || typeof args.profile !== 'object' || Array.isArray(args.profile))) {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'profile is required for create');
  }
  const templateId = String(args?.template_id || args?.templateId || '').trim();
  if (action === 'from_template' && !templateId) {
    throw new CretliMcpToolError(
      MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
      'template_id is required for from_template',
    );
  }
  const expectedRevision = Number(args?.expected_revision ?? args?.expectedRevision);
  if (action === 'update') {
    if (!args?.profile || typeof args.profile !== 'object' || Array.isArray(args.profile)) {
      throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'profile is required for update');
    }
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
      throw new CretliMcpToolError(
        MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
        'expected_revision must be a positive integer for update',
      );
    }
  }
  if (action === 'restore') {
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
      throw new CretliMcpToolError(
        MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
        'expected_revision must be a positive integer for restore',
      );
    }
    if (args?.confirm !== true) {
      throw new CretliMcpToolError(
        MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
        'confirm: true is required for restore',
      );
    }
  }
  const ctx = resolveCretliToolContext(session);
  const result = await client.workspaceWatcherScoutProfiles({
    workspaceFolder: ctx.workspaceFolder,
    action,
    scoutId,
    profile: args?.profile,
    expectedRevision: Number.isInteger(expectedRevision) ? expectedRevision : undefined,
    max: args?.max,
    templateId: templateId || undefined,
    overrides: args?.overrides && typeof args.overrides === 'object' && !Array.isArray(args.overrides)
      ? args.overrides
      : undefined,
    confirm: args?.confirm === true,
  });
  return mcpToolResult(formatScoutProfiles(result), result);
}

const UPDATE_TOOL_PROPERTIES = {
  ...DECISION_OPTION_PROPERTIES,
  action: { type: 'string', description: `One of: ${ACTIONS.join(', ')}` },
  mode: { type: 'string', description: `One of: ${MODES.join(', ')}` },
  enabled: { type: 'boolean' },
  paused: { type: 'boolean', description: 'configure only: global pause. A paused watcher halts decisions and cycle starts without clearing failures/backoff/findings or the active cycle, so resuming continues where it stopped. Independent of stop_reason.' },
  stop_reason: { type: 'string', description: STOP_REASON_DESCRIPTION },
  policy: { type: 'object', description: POLICY_DESCRIPTION },
  claimed_by_chat_id: { type: 'string', description: 'claim_next only: the chat that owns the claim.' },
  ttl_ms: { type: 'integer', minimum: 1, maximum: 86400000, description: 'claim_next only: claim lease duration in milliseconds (default 30000). Live or unknown work is never stolen just because its TTL passed.' },
  harness: { type: 'string', description: 'reset_orchestrator_cooldown only: limit the reset to this harness (omit to reset every cooldown).' },
  model: { type: 'string', description: 'reset_orchestrator_cooldown only: with harness, limit the reset to this model.' },
  todo_id: { type: 'string', description: 'recover_todo / release_unknown_todo / reset_plan_requests / save_plan: target todo id.' },
  idempotency_key: { type: 'string', description: 'recover_todo / release_unknown_todo: optional replay key; report: alias of report_id.' },
  confirm_unknown_release: { type: 'boolean', description: 'release_unknown_todo only: must be true; operator confirms abandoning unknown liveness.' },
  confirm: { type: 'boolean', description: 'release_unknown_todo only: alias of confirm_unknown_release.' },
  findings_hash: { type: 'string', description: 'record_findings only: current review findings hash.' },
  findings_text: { type: 'string', description: 'record_findings only: the review finding summary text (≤2000 chars). Persisted with the hash so the Workspace Scout dedupes against real prior-review findings instead of an opaque hash. Empty clears the stored finding for the todo.' },
  expected_updated_at: { type: 'string', description: 'recover_todo / release_unknown_todo / save_plan: CAS token from todo_show.' },
  plan_markdown: { type: 'string', description: 'save_plan only: draft plan markdown (never sets approvedAt).' },
  outcome: { type: 'string', description: 'report only: success, blocked, or failure.' },
  todo_ids: { type: 'array', items: { type: 'string' }, description: 'report only: todos this cycle covered (defaults to the active cycle todoIds).' },
  cycle_id: { type: 'string', description: 'report only: active cycle id (identity check; from watcher_status).' },
  report_id: { type: 'string', description: 'report only: stable idempotency key for this report (defaults to the cycle id).' },
  summary: { type: 'string', description: 'report only: one line: what was done / blocked / next.' },
  message: { type: 'string', description: 'report only: alias of summary.' },
  reason_code: { type: 'string', description: 'report with outcome blocked only: waits_for_date | needs_human | needs_rescope | env_infra. Unknown values are ignored.' },
  reason_date: { type: 'string', description: 'report with reason_code waits_for_date: the future ISO date (YYYY-MM-DD) the work can resume.' },
  scope_request: SCOPE_REQUEST_SCHEMA,
};

export const WATCHER_MCP_TOOLS = Object.freeze([
  {
    name: 'watcher_status',
    readOnly: true,
    description: 'Read the Workspace Watcher for this chat workspace: durable state (mode, policy, pause, stop reason, failures, findings, plan requests), the live snapshot (ready todos, active/unknown agents) and the last decisions. Safe to call from any harness/chat; it never creates a watcher row.',
    inputSchema: { type: 'object', properties: {} },
    handler: watcherStatusHandler,
  },
  {
    name: 'watcher_set',
    readOnly: false,
    description: 'Set Workspace Watcher operator state: mode (off|observe|autopilot), enabled, paused, stop_reason (empty clears it) and a partial policy patch. Values are validated and nested quietHours/orchestrator are merged. Only the workspace orchestrator chat may change this through MCP; the human operator path is Settings \u2192 Workspace Watcher (REST/UI).',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', description: `One of: ${MODES.join(', ')}` },
        enabled: { type: 'boolean' },
        paused: { type: 'boolean', description: 'Global pause; it preserves failures, backoff, findings and the active cycle so resuming continues where it stopped.' },
        stop_reason: { type: 'string', description: STOP_REASON_DESCRIPTION },
        policy: { type: 'object', description: POLICY_DESCRIPTION },
      },
    },
    handler: (args, env) => runWatcherUpdate({ ...args, action: 'configure' }, env, 'watcher_set'),
  },
  {
    name: 'watcher_report',
    readOnly: false,
    description: 'Report the durable outcome (success|blocked|failure) of the active watcher cycle. Accepted only from that cycle\'s orchestrator chat; a foreign chat gets ok=false/not_orchestrator and cannot close the cycle. Idempotent through idempotency_key/report_id: replaying the same key is a no-op. A "blocked" report is rejected (child_running) while your own implement/fix delegation is still running: keep calling delegation_wait until it is terminal.',
    inputSchema: {
      type: 'object',
      properties: {
        ...DECISION_OPTION_PROPERTIES,
        outcome: { type: 'string', description: 'success, blocked, or failure.' },
        todo_ids: { type: 'array', items: { type: 'string' }, description: 'Todos this cycle covered (defaults to the active cycle todoIds).' },
        cycle_id: { type: 'string', description: 'Active cycle id (identity check; from watcher_status).' },
        idempotency_key: { type: 'string', description: 'Stable key for this report (defaults to the cycle id).' },
        report_id: { type: 'string', description: 'Alias of idempotency_key.' },
        summary: { type: 'string', description: 'One line: what was done / blocked / next.' },
        message: { type: 'string', description: 'Alias of summary.' },
        reason_code: { type: 'string', description: 'With outcome blocked: waits_for_date | needs_human | needs_rescope | env_infra. Unknown values are ignored.' },
        reason_date: { type: 'string', description: 'With reason_code waits_for_date: the future ISO date (YYYY-MM-DD) the work can resume.' },
        scope_request: SCOPE_REQUEST_SCHEMA,
      },
      required: ['outcome'],
    },
    handler: (args, env) => runWatcherUpdate({ ...args, action: 'report' }, env, 'watcher_report'),
  },
  {
    name: 'watcher_recover',
    readOnly: false,
    description: 'Canonical name: watcher_recover (formerly watcher_recover_todo). Release a recoverable `doing` leaf back to `ready` through the same atomic path as autopilot reconcile. Requires todo_id and expected_updated_at (todo revision CAS). Returns already-active, unknown, user-action or conflict without starting duplicate work.',
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string', description: 'Leaf todo id.' },
        expected_updated_at: { type: 'string', description: 'Todo updatedAt CAS token from todo_show / snapshot.doingStates.' },
        idempotency_key: { type: 'string', description: 'Optional stable key; replays return the prior success.' },
      },
      required: ['todo_id', 'expected_updated_at'],
    },
    handler: (args, env) => runWatcherUpdate({ ...args, action: 'recover_todo' }, env, 'watcher_recover'),
  },
  {
    name: 'watcher_claim_next',
    readOnly: false,
    description: 'Atomically claim the next ready todo for the calling workspace using the watcher selection policy (assignment/sibling order, failure ceiling). The claim is CAS-guarded (status doing + claim lease) so two agents cannot take the same todo. Available to any chat in the workspace that wants to take the next item.',
    inputSchema: {
      type: 'object',
      properties: {
        claimed_by_chat_id: { type: 'string', description: 'The chat that owns the claim (defaults to the calling chat).' },
        ttl_ms: { type: 'integer', minimum: 1, maximum: 86400000, description: 'Claim lease duration in milliseconds (default 30000).' },
      },
    },
    handler: (args, env) => runWatcherUpdate({ ...args, action: 'claim_next' }, env, 'watcher_claim_next'),
  },
  {
    name: 'scout_findings',
    readOnly: false,
    description:
      mcpBuiltinToolDescriptionCanonicalPrefix('scout_findings', 'watcher_scout_findings')
      + 'List, accept, reject or submit Workspace Scout proposals (proactive findings: bug, improvement, refactor, security, opportunity, documentation). When policy scoutAutoCreate is true, submitting a finding automatically creates an idea todo with an unapproved plan draft; otherwise a user can accept it to create the todo. Actions: list (default), accept, reject, submit.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'One of: list, accept, reject, submit.' },
        ids: { type: 'array', items: { type: 'string' }, description: 'accept/reject: finding ids to resolve.' },
        id: { type: 'string', description: 'accept/reject: a single finding id (alias of ids).' },
        findings: {
          type: 'array',
          items: { type: 'object' },
          description: 'submit only: proposed findings { title, category, rationale, files[] }.',
        },
        text: { type: 'string', description: 'submit only: raw JSON (fenced block or array) to parse into findings.' },
        scan_id: { type: 'string', description: 'submit only: active scan id from the Scout prompt.' },
        submit_token: { type: 'string', description: 'submit only: submit token from the Scout prompt.' },
        status: { type: 'string', description: 'list only: filter by pending|accepted|rejected.' },
        category: { type: 'string', description: 'list only: filter by category.' },
        scout_id: { type: 'string', description: 'list only: filter findings attributed to one Scout profile.' },
        max: { type: 'integer', minimum: 1, maximum: 200, description: 'list only: maximum rows to return.' },
      },
    },
    handler: watcherScoutFindingsHandler,
  },
  {
    name: 'scout_profiles',
    readOnly: false,
    description:
      mcpBuiltinToolDescriptionCanonicalPrefix('scout_profiles', 'watcher_scout_profiles')
      + 'List and configure Workspace Scout profiles (per-workspace named scanners): list, get, create, update, duplicate, archive, preview, history, run, templates, from_template, restore_preview and restore. Updates use revision CAS (expected_revision): a stale value returns CONFLICT and changes nothing. preview returns the effective config, prompt, matched files and blockers without starting a model. history never returns scan submit tokens. run starts one scan for the given profile id (manual trigger). templates returns the versioned built-in catalog, from_template creates a new profile from one template, and restore_preview/restore diff or re-apply the template-owned task definition. The scan agent itself cannot use the mutating actions.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: `One of: ${SCOUT_PROFILE_ACTIONS.join(', ')}` },
        scout_id: { type: 'string', description: 'get/update/duplicate/archive/preview/run/restore_preview/restore: target profile id. history: optional filter.' },
        profile: { type: 'object', description: 'create/update: the profile configuration { name, objective, instructions, scope, sources, categories, executor, schedule, limits, enabled }.' },
        expected_revision: { type: 'integer', minimum: 1, description: 'update/restore: the current revision from get/list (CAS).' },
        max: { type: 'integer', minimum: 1, maximum: 1000, description: 'history only: maximum rows to return (newest first).' },
        template_id: { type: 'string', description: 'from_template: required template id from `templates`. restore_preview/restore: optional template id (defaults to the profile templateId).' },
        overrides: { type: 'object', description: 'from_template: optional profile fields that win over the template (for example { name }).' },
        confirm: { type: 'boolean', description: 'restore only: must be true; without it the restore is refused.' },
      },
      required: ['action'],
    },
    handler: watcherScoutProfilesHandler,
  },
  // Combined control surface used by the orchestrator prompt (task 4) and docs.
  {
    name: 'watcher_show',
    readOnly: true,
    description: `${mcpBuiltinToolDescriptionCanonicalPrefix('watcher_show', 'workspace_watcher_show')}Show the Workspace Watcher state for this chat workspace: mode, policy, active cycles, guardrail verdict, snapshot counts and recent decisions. Default view=summary (cycles, ready leaves, last ${WATCHER_SUMMARY_DECISIONS} decisions, active blocked_backoff); view=compact adds reports, cycle chats and id lists; view=full returns the raw view (can exceed 50k characters).`,
    inputSchema: { type: 'object', properties: { view: { type: 'string', enum: WATCHER_VIEW_MODES, description: 'summary (default), compact or full.' } } },
    handler: watcherStatusHandler,
  },
  {
    name: 'watcher_stale',
    readOnly: true,
    description: `${mcpBuiltinToolDescriptionCanonicalPrefix('watcher_stale', 'watcher_stale_files')}Find working-tree files whose content exactly matches an older blob from recent commits. Limit is 1–100 commits (default 20).`,
    inputSchema: { type: 'object', properties: { commits: { type: 'integer', minimum: 1, maximum: 100 } } },
    handler: async (args, env) => {
      const context = resolveCretliToolContext(env.session);
      const report = await findStaleWorktreeFiles(context.workspaceFolder, args.commits || 20);
      return mcpToolResult(JSON.stringify(report), report);
    },
  },
  {
    name: 'watcher_update',
    readOnly: false,
    description:
      mcpBuiltinToolDescriptionCanonicalPrefix('watcher_update', 'workspace_watcher_update')
      + 'Update the Workspace Watcher for this chat workspace, or run a manual action. Actions: configure (default), tick, run_cycle, claim_next, recover_todo, release_unknown_todo, reset_plan_requests, reset_orchestrator_cooldown, record_findings, save_plan, report. reset_orchestrator_cooldown clears the orchestrator circuit-breaker cooldowns (optional harness/model); clearing stop_reason never does. Only a human approves a plan; this tool never sets plan.approvedAt. release_unknown_todo requires confirm_unknown_release and releases a stuck unknown doing leaf to ready without bypassing integration/worktree guards. The report action records the durable outcome (success|blocked|failure) of the active cycle and is accepted only from that cycle\'s orchestrator chat.',
    inputSchema: {
      type: 'object',
      properties: UPDATE_TOOL_PROPERTIES,
    },
    handler: (args, env) => runWatcherUpdate(args, env),
  },
]);
