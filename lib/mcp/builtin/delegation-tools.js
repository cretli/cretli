import { assertNoTakeoverInProgress } from '../../persist/delegation-takeovers-persist.js';
/**
 * Builtin Cretli MCP plan and delegation tools.
 */

import { canChatControlDelegation } from '../../delegation-control.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { isFeedbackDerivedTodo } from '../../persist/feedback-store.js';
import { resolveCretliToolContext } from './tool-context.js';
import { requireClientChat, requireClientMethod } from './client-scope.js';
import { resolveTodoIdOrPrefix, todoIdResolutionError } from './todo-tools.js';
import { paginateList, paginateDetail } from './paging.js';
import { mcpToolResult, truncateText } from './result.js';
import { CretliMcpToolError, MCP_BUILTIN_ERROR_CODES, NO_CALLING_CHAT_HINT } from './errors.js';
import { mcpBuiltinToolDescriptionCanonicalPrefix } from '../mcp-tool-names.js';
import { summarizeDelegation as summarizeDelegationQuery } from '../../delegation-query.js';
import {
  mapDelegationRoleToAssignment,
  parseDelegationVerdict,
  resolveDelegationRecordVerdict,
} from '../../delegation-verdict.js';
import { reconcileDelegationRoleAssignment } from '../../delegation-assignment.js';
import { normalizeMcpChatScope } from './chat-scope.js';
import {
  MAX_DELEGATION_PICK_REASON_LENGTH,
  normalizeDelegationPickReason,
} from '../../delegation-request.js';
import {
  DELEGATION_RATING_MAX_SCORE,
  DELEGATION_RATING_MIN_SCORE,
  DELEGATION_RATING_TAGS,
  MAX_DELEGATION_RATING_NOTE_LENGTH,
} from '../../delegation-ratings.js';
import { isTerminalDelegationStatus } from '../../delegation-status.js';
import {
  isRetryableStorageQueueRefusal,
  recordDelegationToolFailure,
  clearDelegationToolFailures,
  retryStorageQueueRefusal,
  STORAGE_QUEUE_RETRY_ATTEMPTS,
  STORAGE_QUEUE_RETRY_DELAYS_MS,
} from '../../delegation-cycle-classify.js';
import { canChatCancelDelegationTree } from '../../delegation-tree-cancel.js';
import {
  buildDelegationLoopReport,
  formatDelegationLoopSummaryLine,
} from '../../delegation-loop-report.js';
import { loadDelegationWorkflows } from '../../persist/delegation-workflows-persist.js';
import { markDelegationReportReadByParent } from '../../delegation-report-context.js';
import { isReviewVerifyInFlight, runReviewVerify } from '../../sdk/sdk-review-verify.ts';
import { classifyVerifyForRow, recordDelegationVerifyResult } from '../../delegation-service.js';
import { BASELINE_SYNC_BUDGET_MS } from '../../review-verify-baseline.js';
import {
  delegationWaitNextStep,
  clampDelegationWaitTimeoutMs,
  delegationWaitMaxMsForHarness,
  isDelegationWaitSatisfied,
  isDelegationWaitSettled,
  DELEGATION_WAIT_FALLBACK_MS,
} from './delegation-wait.js';
import { describeModelResolution } from '../../delegation-executor.js';
import { waitForDelegationChange } from '../../delegation-change-signal.js';
import { resolveDelegationEnv } from '../../delegation-settings.js';
import { isReviewFindingsBlockEnabled } from '../../review-findings-taxonomy.js';
import { parseReviewFindings, summarizeParsedReviewFindings } from '../../review-findings-parse.js';
import { compactMetrics } from '../../delegation-metrics.js';
import { claimQueuedOperatorMessages } from '../../delegation-mailbox.js';

/** Ack reasons the parent channel may set; mirrors the card's ack vocabulary. */
const DELEGATION_ACK_REASONS = Object.freeze(['reviewed', 'accepted']);

function summarizeDelegation(row) {
  const query = summarizeDelegationQuery(row);
  const report = truncateText(row.report || '', 240);
  return {
    id: row.id,
    status: row.status,
    parent_chat_id: row.parentChatId,
    child_chat_id: row.childChatId || '',
    harness: row.executor?.transport || '',
    model: row.executor?.model || '',
    assignment: row.assignment || '',
    work_role: query.workRole || '',
    allow_recheck: row.allowRecheck === true,
    pick_reason: query.pickReason || normalizeDelegationPickReason(row.pickReason),
    plan_revision: row.planRevision,
    unverified: row.unverified !== false,
    attempt_id: query.attemptId || row.attemptId || '',
    run_id: query.runId || row.runId || '',
    attempt_count: Array.isArray(row.attempts) ? row.attempts.length + 1 : 1,
    error: row.error || '',
    report_preview: report.text,
    truncated: report.truncated,
    task_outcome: query.taskOutcome || 'unspecified',
    interrupt_code: query.interruptCode || '',
    run_stopping: query.runStopping === true,
    slot_occupied: query.slotOccupied === true,
    verdict: resolveDelegationRecordVerdict(row),
    report_degraded: row.reportDegraded === true,
    report_summary: String(row.reportSummary || ''),
    verify_result: query.verifyResult,
    verify_required: row.verifyRequired === true,
    review_can_run_tests: row.reviewCanRunTests === true,
    review_can_run_tests_source: String(row.reviewCanRunTestsSource || ''),
    review_subject: String(row.reviewSubject || 'other'),
    review_subject_source: String(row.reviewSubjectSource || 'unknown'),
    queued_at: String(row.queuedAt || ''),
    // Value stored at the first start; null on legacy rows that predate the field.
    review_uncertified: row.reviewUncertified === true || row.reviewUncertified === false
      ? row.reviewUncertified
      : null,
    acknowledged_actor: String(row.acknowledgedActor || ''),
  };
}

/** Compact list DTO version; `detail: "full"` keeps the legacy shape. */
const DELEGATION_LIST_DTO_VERSION = 2;
const COMPACT_ERROR_CHARS = 240;
const COMPACT_FAILURE_IDS_LIMIT = 10;
const COMPACT_FAILURE_ID_CHARS = 240;
const VERIFY_COMPACT_KEYS = Object.freeze([
  'status', 'exitCode', 'verdict', 'source', 'recordedAt', 'attemptId', 'materialRevision', 'ids', 'stale', 'rawOk',
  'implementDelegationId',
]);

function compactFailureIds(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, COMPACT_FAILURE_IDS_LIMIT).map((id) => String(id || '').slice(0, COMPACT_FAILURE_ID_CHARS));
}

/**
 * `quarantined_ids` (with failing subset), `flaky_retry_ids` and the expired
 * quarantine entries of a verify result.
 *
 * @param {any} verify
 * @returns {{ quarantined_ids: string[], quarantined_failed_ids: string[], flaky_retry_ids: string[], quarantine_expired_ids: string[] }}
 */
export function verifyQuarantineFields(verify) {
  const quarantined = Array.isArray(verify?.quarantined) ? verify.quarantined : [];
  return {
    quarantined_ids: compactFailureIds(quarantined.map((q) => q?.id)),
    quarantined_failed_ids: compactFailureIds(quarantined.filter((q) => q?.ok !== true).map((q) => q?.id)),
    flaky_retry_ids: compactFailureIds(verify?.flakyRetryIds),
    quarantine_expired_ids: compactFailureIds(verify?.quarantineExpired),
  };
}

/**
 * Compact verify state for list rows: keeps the gate evidence (status, counts,
 * revision) and drops outputTail, per-test results and dataDir. The full
 * record stays available through delegation_show.
 */
function compactVerifyResult(verify) {
  if (!verify || typeof verify !== 'object') return null;
  const out = {};
  for (const key of VERIFY_COMPACT_KEYS) {
    if (verify[key] !== undefined) out[key] = verify[key];
  }
  out.new_failure_count = Array.isArray(verify.newFailures) ? verify.newFailures.length : 0;
  out.preexisting_failure_count = Array.isArray(verify.preexistingFailures) ? verify.preexistingFailures.length : 0;
  out.flaky_failure_count = Array.isArray(verify.flakyFailures) ? verify.flakyFailures.length : 0;
  out.new_failure_ids = compactFailureIds(verify.newFailures);
  out.preexisting_failure_ids = compactFailureIds(verify.preexistingFailures);
  out.flaky_failure_ids = compactFailureIds(verify.flakyFailures);
  // Quarantine / isolated-retry evidence (lib/test-quarantine.js); empty on legacy rows.
  Object.assign(out, verifyQuarantineFields(verify));
  out.baseline_source = String(verify.baseline?.source || '');
  out.detail_available = true;
  return out;
}

function summarizeDelegationForList(row, { full = false } = /** @type {any} */ ({})) {
  const summary = summarizeDelegation(row);
  if (full) return summary;
  const metrics = compactMetrics(row.metrics);
  return {
    ...summary,
    // Optional: present only when the attempt measured something. Unmeasured
    // keys are omitted rather than sent as null, and `detail: "full"` keeps the
    // legacy shape without this field.
    ...(metrics ? { metrics } : {}),
    error: String(summary.error || '').slice(0, COMPACT_ERROR_CHARS),
    verify_result: compactVerifyResult(summary.verify_result),
    verify_recorded: Boolean(summary.verify_result),
    verify_pending: Boolean(row.verifyPending),
    report_length: String(row.report || '').length,
    report_full_via: 'delegation_show',
  };
}

function formatDelegationListLine(row) {
  return `${row.status}  ${row.id}  ${row.harness}/${row.model}`;
}

/** Finding statuses that no longer need work in this leaf. */
const CLOSED_FINDING_STATUSES = new Set(['FIXED', 'OUT_OF_SCOPE', 'FOLLOW_UP']);

function summarizeWaitItem(row, workspaceFolder) {
  const summary = summarizeDelegation(row);
  const terminal = isTerminalDelegationStatus(row.status);
  const verify = terminal ? compactVerifyResult(summary.verify_result) : null;
  const verifyStatus = terminal ? (row.verifyPending ? 'pending' : verify?.status || null) : null;
  let findings = null;
  if (terminal && summary.assignment === 'review'
      && isReviewFindingsBlockEnabled(resolveDelegationEnv(workspaceFolder))) {
    const parsed = parseReviewFindings(row.report);
    if (parsed.source === 'json') {
      // Count only findings that are still open: a PASS whose report lists a FIXED
      // or out-of-scope P1 must not read as an open P1.
      const open = parsed.findings.filter((finding) => !CLOSED_FINDING_STATUSES.has(String(finding?.status || '')));
      findings = { P1: 0, P2: 0, P3: 0, ...summarizeParsedReviewFindings({ ...parsed, findings: open }).byPriority };
    }
  }
  return {
    id: summary.id,
    status: summary.status,
    slot_occupied: summary.slot_occupied,
    run_stopping: summary.run_stopping,
    task_outcome: summary.task_outcome,
    interrupt_code: summary.interrupt_code,
    verdict: summary.verdict,
    verify_status: verifyStatus,
    findings_by_priority: findings,
    next_step: terminal ? delegationWaitNextStep({
      verdict: summary.verdict, verifyStatus, verifyRequired: summary.verify_required,
      workRole: summary.work_role, assignment: summary.assignment,
      newFailureCount: verify?.new_failure_count,
    }) : null,
    harness: summary.harness,
    model: summary.model,
    assignment: summary.assignment,
    work_role: summary.work_role,
    error: summary.error,
  };
}

function formatWaitItemLine(item) {
  return `${item.id} status=${item.status} slot_occupied=${item.slot_occupied} run_stopping=${item.run_stopping} task_outcome=${item.task_outcome} interrupt_code=${item.interrupt_code || '-'} verdict=${item.verdict} verify_status=${item.verify_status || '-'} findings_by_priority=${JSON.stringify(item.findings_by_priority)} next_step=${item.next_step || '-'}`;
}

function parseWaitIds(args) {
  const raw = args?.ids;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'ids is required');
  }
  const ids = [...new Set(raw.map((value) => String(value || '').trim()).filter(Boolean))];
  if (ids.length === 0) {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'ids is required');
  }
  return ids;
}

function parseWaitUntil(args) {
  const raw = String(args?.until || 'all').trim() || 'all';
  if (raw !== 'all' && raw !== 'any') {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'until must be all or any');
  }
  return raw;
}

function throwIfWaitAborted(signal) {
  if (!signal?.aborted) return;
  throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'MCP call cancelled');
}

function hashDetail(text) {
  return createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 16);
}

function delegationFieldRevision(row, field) {
  const source = field === 'plan' ? (row.planMarkdown || '') : (row.report || '');
  return `${row.id}:${field}:${hashDetail(source)}`;
}

/** Attempts (first try included) for a `delegation_start` / `delegation_ack` storage refusal. */
export const DELEGATION_STORAGE_RETRY_ATTEMPTS = STORAGE_QUEUE_RETRY_ATTEMPTS;
/** Base wait before the 2nd and 3rd attempt; each gets up to +50% jitter. */
export const DELEGATION_STORAGE_RETRY_DELAYS_MS = STORAGE_QUEUE_RETRY_DELAYS_MS;
/** Code of the error thrown once every attempt expired in the storage queue. */
export const DELEGATION_STORAGE_EXPIRED_CODE = 'storage_queue_expired';

const delegationStorageRetryStats = { retried: 0, recovered: 0, exhausted: 0 };

/** Process-wide counters of the storage retry (diagnostics and tests). */
export function readDelegationStorageRetryStats() {
  return { ...delegationStorageRetryStats };
}

/** Test hook: zero the storage retry counters. */
export function resetDelegationStorageRetryStats() {
  delegationStorageRetryStats.retried = 0;
  delegationStorageRetryStats.recovered = 0;
  delegationStorageRetryStats.exhausted = 0;
}

/**
 * Run one `delegation_start` / `delegation_ack` call and repeat it, with
 * backoff, only when storage refused it before anything committed: code
 * `busy`, `commitState: 'not_committed'`, `retryable: true` (a request that
 * expired in the storage queue or was refused by a full queue; see
 * `lib/storage/receipts.md`). Every other error, `commitState: 'unknown'`
 * included, is rethrown at once: an `unknown_commit` is reconciled through
 * `lib/storage/command-receipts.js`, never blindly repeated. Repeating is
 * safe because the start is idempotent by `idempotency_key` (a second call
 * replays the stored record) and an ack only stamps the same fields again.
 *
 * After the last attempt the error carries an infra cause
 * (`code: storage_queue_expired`, `infraCause`, message with the
 * `Storage request expired in queue` text the cycle classifier matches).
 * Any final failure is remembered for the calling chat so the Watcher can
 * tell a storage-only cycle failure from a real one when it closes the cycle;
 * a later successful call of the same chat forgets them.
 *
 * @template T
 * @param {string} tool
 * @param {Record<string, any> | null | undefined} session
 * @param {(attempt: number) => Promise<T>} run
 * @param {{ attempts?: number, delaysMs?: readonly number[], sleep?: (ms: number) => Promise<void>, random?: () => number }} [options]
 * @returns {Promise<T>}
 */
export async function runWithDelegationStorageRetry(tool, session, run, options = {}) {
  const attempts = Math.max(1, Math.floor(Number(options.attempts) || DELEGATION_STORAGE_RETRY_ATTEMPTS));
  let chatId = '';
  try {
    chatId = String(session?.chatId || '').trim();
  } catch {
    chatId = '';
  }
  let retried = false;
  /** @type {unknown} */
  let lastError = null;
  try {
    const value = await retryStorageQueueRefusal(run, {
      attempts,
      delaysMs: Array.isArray(options.delaysMs) ? options.delaysMs : DELEGATION_STORAGE_RETRY_DELAYS_MS,
      sleep: options.sleep,
      random: options.random,
      onRetry: () => {
        retried = true;
        delegationStorageRetryStats.retried += 1;
      },
    });
    if (retried) delegationStorageRetryStats.recovered += 1;
    // Only failures since the chat's last successful start / ack describe a
    // cycle that later fails (see clearDelegationToolFailures).
    clearDelegationToolFailures(chatId);
    return value;
  } catch (error) {
    if (!isRetryableStorageQueueRefusal(error)) {
      recordDelegationToolFailure({ chatId, tool, error });
      throw error;
    }
    lastError = error;
  }
  delegationStorageRetryStats.exhausted += 1;
  const cause = /** @type {any} */ (lastError);
  const exhausted = new CretliMcpToolError(
    DELEGATION_STORAGE_EXPIRED_CODE,
    `${tool}: Storage request expired in queue on all ${attempts} attempts (infrastructure: the server is overloaded, nothing was committed). Retry later; this is not a task failure.`,
    { reason: `infra:${DELEGATION_STORAGE_EXPIRED_CODE}`, attempts, commitState: 'not_committed', operation: String(cause?.details?.operation || '') },
  );
  /** @type {any} */ (exhausted).infraCause = DELEGATION_STORAGE_EXPIRED_CODE;
  /** @type {any} */ (exhausted).cause = lastError;
  recordDelegationToolFailure({ chatId, tool, error: exhausted });
  throw exhausted;
}

function throwIfFailed(result, fallback) {
  if (result?.ok === false) {
    const err = new Error(result.error || fallback);
    /** @type {any} */ (err).code = result.code;
    /** @type {any} */ (err).status = result.status;
    /** @type {any} */ (err).delegationId = result.delegationId || result.id || result.delegation?.id || '';
    /** @type {any} */ (err).attemptId = result.attemptId || result.delegation?.attemptId || '';
    /** @type {any} */ (err).reason = result.reason || '';
    throw err;
  }
}

/**
 * Workflow writes belong to the calling parent chat. Model-supplied chat_id is
 * not a substitute for the session identity.
 *
 * @param {Record<string, any>} client
 * @param {Record<string, any>} session
 * @param {unknown} requestedChatId
 * @param {{ write?: boolean }} [options]
 */
async function requireWorkflowParentChat(client, session, requestedChatId, options = {}) {
  const ctx = resolveCretliToolContext(session);
  const sessionChatId = String(ctx.chatId || '').trim();
  if (!sessionChatId) {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, `chat_id is required. ${NO_CALLING_CHAT_HINT}`);
  }
  const requested = String(requestedChatId || '').trim();
  if (requested && requested !== sessionChatId) {
    throw new CretliMcpToolError(
      MCP_BUILTIN_ERROR_CODES.CONFLICT,
      'Workflow state applies only to the calling parent chat.',
    );
  }
  const chat = await requireClientChat(client, {
    chatId: sessionChatId,
    workspaceFolder: ctx.workspaceFolder,
    workspaceFile: ctx.workspaceFile,
  });
  if (options.write === true && String(chat.delegationParentChatId || '').trim()) {
    throw new CretliMcpToolError(
      MCP_BUILTIN_ERROR_CODES.CONFLICT,
      'Only the parent chat of this session can update workflow state.',
    );
  }
  return { ctx, chat };
}

/**
 * Tree reads are scoped by the session chat, never by a model-supplied id: a
 * child must not read another tree by passing someone else's chat_id.
 *
 * @param {Record<string, any>} session
 * @param {unknown} requestedChatId
 * @returns {{ ctx: Record<string, any>, chatId: string }}
 */
function requireTreeViewerChat(session, requestedChatId) {
  const ctx = resolveCretliToolContext(session);
  const sessionChatId = String(ctx.chatId || '').trim();
  if (!sessionChatId) {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'chat_id is required');
  }
  const requested = String(requestedChatId || '').trim();
  if (requested && requested !== sessionChatId) {
    throw new CretliMcpToolError(
      MCP_BUILTIN_ERROR_CODES.CONFLICT,
      'The delegation tree can only be read for the calling chat.',
    );
  }
  return { ctx, chatId: sessionChatId };
}

function formatTreeNodeLine(node) {
  const indent = '  '.repeat(Math.max(0, Number(node.depth) - 1));
  return `${indent}${node.status}  ${node.id}  ${node.harness}/${node.model}  [${node.relation}] depth=${node.depth}`;
}

/**
 * @param {Record<string, any>} snapshot
 * @returns {string}
 */
function formatTreeSnapshotText(snapshot) {
  const { slots, budget } = snapshot.counters;
  const header = [
    `viewer=${snapshot.viewer} root_chat=${snapshot.root_chat_id} total=${snapshot.total}`,
    `slots(by root_delegation_id): occupied=${slots.occupied_total} limit=${slots.limit || 'off'}`,
    `budget(by root_chat_id): measured=${budget.measured} tokens=${budget.tokens}/${budget.budget_tokens || '-'} usd=${budget.usd}/${budget.budget_usd || '-'}`,
  ];
  const lines = snapshot.nodes.length === 0 ? ['(no delegations)'] : snapshot.nodes.map(formatTreeNodeLine);
  if (snapshot.next_cursor) lines.push(`next_cursor=${snapshot.next_cursor}`);
  return [...header, ...lines].join('\n');
}

export const DELEGATION_MCP_TOOLS = Object.freeze([
  {
    name: 'chat_plan_show',
    readOnly: true,
    description: 'Show the saved plan for a chat in this project. Use cursor to read further pages of the same revision.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string', description: 'Defaults to the calling chat.' },
        cursor: { type: 'string' },
      },
    },
    async handler(args, { client, session }) {
      requireClientMethod(client, 'getChatPlan');
      const ctx = resolveCretliToolContext(session);
      const chatId = String(args?.chat_id || ctx.chatId || '').trim();
      const chat = await requireClientChat(client, {
        chatId,
        workspaceFolder: ctx.workspaceFolder,
        workspaceFile: ctx.workspaceFile,
      });
      const chatWorkspaceFolder = String(chat.workspaceFolder || ctx.workspaceFolder).trim();
      const plan = await client.getChatPlan({
        chatId: chat.id,
        workspaceFolder: chatWorkspaceFolder,
      });
      const body = String(plan?.body || plan?.markdown || '');
      if (!body.trim()) {
        return mcpToolResult('No saved plan for this chat.', { chat_id: chat.id, plan: null });
      }
      const revision = String(plan.revision ?? '');
      const page = paginateDetail(body, { cursor: args?.cursor, revision, field: 'body' });
      return mcpToolResult(
        `Plan revision ${plan.revision} for ${chat.title || chat.id}\n${page.text}`,
        {
          chat_id: chat.id,
          revision: plan.revision,
          updated_at: plan.updatedAt || '',
          content_hash: plan.contentHash || '',
          title: plan.title || '',
          body: page.text,
          truncated: page.truncated,
          next_cursor: page.next_cursor,
        },
      );
    },
  },
  {
    name: 'delegation_list',
    readOnly: true,
    description: 'List plan-execution delegations for a chat. Defaults to the calling chat in this project. detail=compact (default) omits verify logs; detail=full preserves the legacy row shape. Use delegation_show for full verify evidence and paginated reports. Pass scope=all to read another project. List text uses the full UUID. scope=tree retains its existing snapshot shape.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        status: { type: 'string' },
        limit: { type: 'number' },
        cursor: { type: 'string' },
        detail: { type: 'string', enum: ['compact', 'full'], description: 'compact (default; verify outputTail/results/dataDir omitted, use delegation_show for them) or full (legacy per-row verify_result). Does not change the scope=tree snapshot shape.' },
        scope: { type: 'string', description: 'workspace (default), all, or tree (the calling chat\'s delegation tree: a root chat sees all descendants, a child sees its own subtree and ancestors; read-only; chat_id must be omitted or equal the calling chat).' },
      },
    },
    async handler(args, { client, session }) {
      const detail = args?.detail === undefined ? 'compact' : args.detail;
      if (detail !== 'compact' && detail !== 'full') {
        throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'detail must be compact or full');
      }
      if (String(args?.scope || '').trim().toLowerCase() === 'tree') {
        requireClientMethod(client, 'getDelegationTree');
        const viewer = requireTreeViewerChat(session, args?.chat_id);
        const snapshot = await client.getDelegationTree({
          chatId: viewer.chatId,
          workspaceFolder: viewer.ctx.workspaceFolder,
          workspaceFile: viewer.ctx.workspaceFile,
          status: String(args?.status || '').trim(),
          cursor: args?.cursor,
          limit: args?.limit,
        });
        return mcpToolResult(formatTreeSnapshotText(snapshot), {
          items: snapshot.nodes,
          next_cursor: snapshot.next_cursor,
          counters: snapshot.counters,
        });
      }
      requireClientMethod(client, 'listDelegations');
      const ctx = resolveCretliToolContext(session);
      const chatId = String(args?.chat_id || ctx.chatId || '').trim();
      const scope = normalizeMcpChatScope(args?.scope);
      const chat = await requireClientChat(client, {
        chatId,
        workspaceFolder: ctx.workspaceFolder,
        workspaceFile: ctx.workspaceFile,
        .../** @type {any} */ ({ skipWorkspace: scope === 'all' }),
      });
      const status = String(args?.status || '').trim();
      const rows = await client.listDelegations({
        chatId: chat.id,
        workspaceFolder: ctx.workspaceFolder,
        .../** @type {any} */ ({ skipWorkspace: scope === 'all' }),
      });
      const filtered = rows.filter((row) => {
        if (status && String(row.status) !== status) return false;
        return true;
      });
      const page = paginateList(filtered, args);
      const full = detail === 'full';
      const items = page.items.map((row) => summarizeDelegationForList(row, { full }));
      const text = items.length === 0 ? '(no delegations)' : items.map(formatDelegationListLine).join('\n');
      return mcpToolResult(text, {
        items,
        next_cursor: page.next_cursor,
        dto_version: full ? 1 : DELEGATION_LIST_DTO_VERSION,
        detail: full ? 'full' : 'compact',
      });
    },
  },
  {
    name: 'delegation_tree',
    readOnly: true,
    description: 'Read-only, paginated view of the delegation tree of the calling chat: root, ancestors and descendants with statuses, plus occupied-slot counters (scope root_delegation_id) and tree budget counters (scope root_chat_id). A root chat sees every descendant; a child chat sees its own subtree and its ancestors, never siblings or another tree. Contains no report bodies.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string', description: 'Optional; must equal the calling chat.' },
        root_delegation_id: { type: 'string', description: 'Narrow to one tree of this chat.' },
        status: { type: 'string' },
        limit: { type: 'number' },
        cursor: { type: 'string' },
      },
    },
    async handler(args, { client, session }) {
      requireClientMethod(client, 'getDelegationTree');
      const viewer = requireTreeViewerChat(session, args?.chat_id);
      const snapshot = await client.getDelegationTree({
        chatId: viewer.chatId,
        workspaceFolder: viewer.ctx.workspaceFolder,
        workspaceFile: viewer.ctx.workspaceFile,
        rootDelegationId: String(args?.root_delegation_id || '').trim(),
        status: String(args?.status || '').trim(),
        cursor: args?.cursor,
        limit: args?.limit,
      });
      return mcpToolResult(formatTreeSnapshotText(snapshot), snapshot);
    },
  },
  {
    name: 'delegation_show',
    readOnly: true,
    description: 'Show delegation status and a paginated report or plan. Accepts a full UUID or a unique UUID prefix of at least 8 characters from the calling chat. Terminal statuses are completed, failed, cancelled, and interrupted — not finished. completed does not mean the slot is free or that the report is reviewed. Follow next_cursor; inbox previews omit the ending VERDICT.',
    inputSchema: {
      type: 'object',
      properties: {
        delegation_id: { type: 'string', description: 'Full UUID or unique prefix (at least 8 characters) in the calling chat.' },
        field: { type: 'string', description: 'report (default) or plan' },
        cursor: { type: 'string' },
      },
      required: ['delegation_id'],
    },
    async handler(args, { client, session }) {
      requireClientMethod(client, 'getDelegation');
      const ctx = resolveCretliToolContext(session);
      const delegationId = String(args?.delegation_id || '').trim();
      if (!delegationId) {
        throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'delegation_id is required');
      }
      let row = await client.getDelegation({
        delegationId,
        workspaceFolder: ctx.workspaceFolder,
      });
      const canResolvePrefix = delegationId.length >= 8
        && /[0-9a-f]/i.test(delegationId)
        && /^[0-9a-f-]+$/i.test(delegationId)
        && ctx.chatId
        && typeof client.listDelegations === 'function';
      if (!row && canResolvePrefix) {
        const rows = await client.listDelegations({
          chatId: ctx.chatId,
          workspaceFolder: ctx.workspaceFolder,
        });
        const matches = rows.filter((item) => String(item.id || '').toLowerCase().startsWith(delegationId.toLowerCase()));
        if (matches.length > 1) {
          throw new CretliMcpToolError(
            MCP_BUILTIN_ERROR_CODES.CONFLICT,
            `Delegation prefix is ambiguous: ${delegationId}`,
          );
        }
        if (matches.length === 1) {
          row = await client.getDelegation({
            delegationId: matches[0].id,
            workspaceFolder: ctx.workspaceFolder,
          });
        }
      }
      if (!row) {
        throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.NOT_FOUND, `Delegation not found: ${delegationId}`);
      }
      const field = String(args?.field || 'report').trim() || 'report';
      if (field !== 'report' && field !== 'plan') {
        throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'field must be report or plan');
      }
      const revision = delegationFieldRevision(row, field);
      const source = field === 'plan' ? (row.planMarkdown || '') : (row.report || '');
      const page = paginateDetail(source, { cursor: args?.cursor, revision, field });
      // The first page puts the terminal report into the parent's context.
      // Record that as delivery so the queued mailbox final_report does not wake
      // the same parent with the same body again (a "re-delivery" run). It
      // changes only delivery bookkeeping, never the job state.
      if (
        field === 'report'
        && !String(args?.cursor || '').trim()
        && canChatControlDelegation(row, ctx.chatId)
        && String(row.report || '').trim()
        && isTerminalDelegationStatus(row.status)
      ) {
        markDelegationReportReadByParent(row.id);
      }
      /** @type {Record<string, any>} */
      const summary = {
        ...summarizeDelegation(row),
        // Same root delegation_verify uses: the frozen execution folder.
        verify_running: isReviewVerifyInFlight({
          projectRoot: String(row.executionFolder || '').trim() || ctx.workspaceFolder,
        }),
      };
      summary.verify_recorded = Boolean(summary.verify_result);
      /** @type {any} */ (summary).verify_pending = Boolean(row.verifyPending);
      const quarantineFields = summary.verify_result ? verifyQuarantineFields(summary.verify_result) : null;
      if (quarantineFields) Object.assign(summary, quarantineFields);
      const quarantineLine = quarantineFields && (quarantineFields.quarantined_ids.length || quarantineFields.flaky_retry_ids.length || quarantineFields.quarantine_expired_ids.length)
        ? `verify_flakes: flaky_failure_ids=${(summary.verify_result.flakyFailures || []).join(',') || '-'} flaky_retry_ids=${quarantineFields.flaky_retry_ids.join(',') || '-'} quarantined_ids=${quarantineFields.quarantined_ids.join(',') || '-'} quarantined_failed_ids=${quarantineFields.quarantined_failed_ids.join(',') || '-'} quarantine_expired_ids=${quarantineFields.quarantine_expired_ids.join(',') || '-'}`
        : '';
      const text = [
        `Delegation ${row.id} status=${row.status} task_outcome=${summary.task_outcome} slot_occupied=${summary.slot_occupied} run_stopping=${summary.run_stopping} interrupt_code=${summary.interrupt_code || '-'} verdict=${summary.verdict}${summary.report_degraded ? ' report_degraded=true' : ''}`,
        `attempt_id: ${summary.attempt_id || '-'} run_id: ${summary.run_id || '-'}`,
        `review_subject: ${summary.review_subject} (${summary.review_subject_source})`,
        summary.report_degraded && summary.report_summary ? `report_summary: ${summary.report_summary}` : '',
        `review_verify: ${summary.verify_result ? `${summary.verify_result.status} exit=${summary.verify_result.exitCode} verdict=${summary.verify_result.verdict || '-'} data_dir=${summary.verify_result.dataDir || '-'}${summary.verify_result.baseline ? ` new=${(summary.verify_result.newFailures || []).length} preexisting=${(summary.verify_result.preexistingFailures || []).length} baseline=${summary.verify_result.baseline.source}` : ''}` : 'not recorded'} verify_recorded=${summary.verify_recorded} verify_running=${summary.verify_running} verify_pending=${/** @type {any} */ (summary).verify_pending} ids=${(summary.verify_result?.ids || []).join(',') || '-'} source=${summary.verify_result?.source || '-'}${summary.verify_required ? ' (required: executor cannot run the runner)' : ''}`,
        quarantineLine,
        `executor: ${row.executor?.transport || '-'} / ${row.executor?.model || '-'}`,
        `child_chat: ${row.childChatId || '-'}`,
        row.error ? `error: ${row.error}` : '',
        page.truncated ? `truncated=true next_cursor=${page.next_cursor}` : '',
        `${field}:\n${page.text}`,
      ].filter(Boolean).join('\n');
      return mcpToolResult(text, {
        ...summary,
        field,
        [field]: page.text,
        truncated: page.truncated,
        next_cursor: page.next_cursor,
        revision,
      });
    },
  },
  {
    name: 'delegation_verify',
    readOnly: false,
    description: 'Run the host-owned review-verify catalog for one of your delegation jobs and persist its hard result on the record (implement, fix, or review). After implement/fix the orchestrator runs this before code review; a failed verify blocks review starts until material changes or verify passes. Also use when the child reviewer cannot run tests (`review_can_run_tests=false` / `verify_required=true`); a PASS review without required verify evidence does not close the leaf. IDs are restricted to the audited catalog and new audited tests are picked up without a restart.',
    inputSchema: {
      type: 'object',
      properties: {
        delegation_id: { type: 'string' },
        ids: { type: 'array', items: { type: 'string' } },
      },
      required: ['delegation_id'],
    },
    async handler(args, { client, session }) {
      requireClientMethod(client, 'getDelegation');
      const ctx = resolveCretliToolContext(session);
      const id = String(args?.delegation_id || '').trim();
      const row = await client.getDelegation({ delegationId: id, workspaceFolder: ctx.workspaceFolder });
      if (!row) throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.NOT_FOUND, `Delegation not found: ${id}`);
      if (!canChatControlDelegation(row, ctx.chatId)) {
        throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.OUT_OF_SCOPE, 'Only the parent chat may verify this delegation.');
      }
      // Tests run in the delegation's frozen execution folder, not in the
      // logical workspace that keys TODO/scope.
      const verifyRoot = String(row.executionFolder || '').trim() || ctx.workspaceFolder;
      const result = await runReviewVerify({ ids: Array.isArray(args?.ids) ? args.ids : [], projectRoot: verifyRoot });
      const verdict = resolveDelegationRecordVerdict(row);
      if (result.notApplicable) {
        // Nothing to run is not a failure: record nothing, so the review
        // state stays what the verify policy for this job says.
        return mcpToolResult(`review_verify=not_applicable\n${result.error}`, {
          delegation_id: row.id,
          verify_result: { status: 'not_applicable', verdict, source: 'delegation_verify' },
        });
      }
      // Sync path: never chained, baseline capped under the 60 s bridge ceiling.
      const classification = result.ok ? null : await classifyVerifyForRow({ result, row, root: verifyRoot, budgetMs: BASELINE_SYNC_BUDGET_MS });
      const saved = await recordDelegationVerifyResult({
        delegationId: row.id,
        attemptId: row.attemptId,
        result,
        classification,
        verdict,
        source: 'delegation_verify',
      });
      const status = saved?.verifyResult?.status || /** @type {any} */ (classification)?.status || (result.ok ? 'passed' : 'failed');
      const verifyResult = {
        status,
        exitCode: status === 'passed' ? 0 : 1,
        verdict,
        source: 'delegation_verify',
        dataDir: result.dataDir || '',
        newFailures: /** @type {any} */ (classification)?.newFailures || [],
        preexistingFailures: /** @type {any} */ (classification)?.preexistingFailures || [],
        flakyFailures: /** @type {any} */ (classification)?.flakyFailures || [],
        flakyRetryIds: /** @type {any} */ (classification)?.flakyRetryIds || [],
        quarantined: /** @type {any} */ (classification)?.quarantined || [],
        baselineSource: /** @type {any} */ (classification)?.baseline?.source || '',
      };
      const counts = classification
        ? ` new=${verifyResult.newFailures.length} preexisting=${verifyResult.preexistingFailures.length} baseline=${verifyResult.baselineSource}`
        : '';
      return mcpToolResult(`review_verify=${verifyResult.status} exit=${verifyResult.exitCode} verdict=${verifyResult.verdict || '-'}${counts}\n${result.output || result.error || ''}`, { delegation_id: row.id, verify_result: verifyResult });
    },
  },
  {
    name: 'delegation_wait',
    readOnly: true,
    description: 'Bounded long-poll for jobs started by this parent chat. Returns done when each id is terminal and slot_occupied is false (until=all) or when any id is (until=any). Default timeout_ms=25000, max 25000; harnesses whose MCP client limit was confirmed live (explicit allowlist in delegation-wait.js, keyed by session.harness) may wait up to 55000. Call again on pending. Terminal items include verdict, verify_status, findings_by_priority and advisory next_step. Does not return the full report — use delegation_show. Always read it on FAIL, BLOCKED, conflict/unspecified and before closing a leaf.',
    inputSchema: {
      type: 'object',
      properties: {
        ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Delegation UUIDs owned by the calling parent chat.',
        },
        until: { type: 'string', description: 'all (default) or any.' },
        timeout_ms: { type: 'number', description: 'Default 25000, max 25000 (55000 on allowlisted harnesses); the bridge HTTP limit is raised above the wait.' },
      },
      required: ['ids'],
    },
    async handler(args, { client, session, signal }) {
      requireClientMethod(client, 'getDelegation');
      const ctx = resolveCretliToolContext(session);
      const caller = await requireClientChat(client, {
        chatId: ctx.chatId,
        workspaceFolder: ctx.workspaceFolder,
        workspaceFile: ctx.workspaceFile,
      });
      const ids = parseWaitIds(args);
      const until = parseWaitUntil(args);
      const timeoutMs = clampDelegationWaitTimeoutMs(
        args?.timeout_ms,
        delegationWaitMaxMsForHarness(session?.harness),
      );
      const startedAt = Date.now();
      async function loadRows() {
        const rows = [];
        for (const id of ids) {
          const row = await client.getDelegation({
            delegationId: id,
            workspaceFolder: ctx.workspaceFolder,
          });
          if (!row) {
            throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.NOT_FOUND, `Delegation not found: ${id}`);
          }
          assertNoTakeoverInProgress({ delegationId: row.id });
          if (!canChatControlDelegation(row, caller.id)) {
            throw new CretliMcpToolError(
              MCP_BUILTIN_ERROR_CODES.OUT_OF_SCOPE,
              'Delegation wait is limited to jobs started by this parent chat.',
            );
          }
          rows.push(row);
        }
        return rows;
      }
      while (true) {
        throwIfWaitAborted(signal);
        const rows = await loadRows();
        const items = rows.map((row) => summarizeWaitItem(row, ctx.workspaceFolder));
        const settled = rows.filter(isDelegationWaitSettled).length;
        const done = isDelegationWaitSatisfied(rows, until);
        const status = done ? 'done' : 'pending';
        const remaining = Math.max(0, timeoutMs - (Date.now() - startedAt));
        if (done || remaining === 0) {
          const text = [
            `delegation_wait status=${status} until=${until} settled=${settled}/${items.length}`,
            ...items.map(formatWaitItemLine),
          ].join('\n');
          // Operator messages queued while this chat sat in a tool call are surfaced here.
          const operatorMessages = await claimQueuedOperatorMessages(caller.id);
          const withOperator = operatorMessages.length
            ? `${text}\n${operatorMessages.map((m) => `[Operator message from ${m.sender}] ${m.body}`).join('\n')}`
            : text;
          return mcpToolResult(withOperator, { status, until, timeout_ms: timeoutMs, items, ...(operatorMessages.length ? { operator_messages: operatorMessages } : {}) });
        }
        // Block on the persist change signal instead of a 50 ms hot poll. The
        // wait wakes on any id's write, on the fallback re-check, or when the
        // remaining budget elapses; only then does it read the rows again.
        await waitForDelegationChange(ids, {
          signal,
          timeoutMs: remaining,
          fallbackMs: DELEGATION_WAIT_FALLBACK_MS,
        });
      }
    },
  },
  {
    name: 'delegation_start',
    readOnly: false,
    description: 'Start a Cretli child chat on another harness/model (DeepSeek, OpenCode, Qwen, Claude, Codex, OpenRouter, Mistral, CodeBuddy, or Cursor). Use this for a sub-chat or review when Cursor Task does not list that model. Source: saved plan, history message, or task_text. Call model_list(harness, enabled_only=true) first. The same gates as model_pick apply to a named model: a *flash* review and a premium review (tier 4+) without a pick_reason are refused unless confirm_flash_review / confirm_premium_review is set, and an uncertified review harness is refused. A pair cooling down after a recent startup failure (`startup_failure` lockout) is skipped by model_pick but may still be started explicitly here — the response includes a warning with reset_at, while pick_id-linked starts stay blocked. A transient executor startup failure (e.g. transport not started or a first-event timeout after accept) is retried server-side with a fresh attempt after a short delay (default 1 retry, max 3 via `CRETLI_STARTUP_FAILURE_RETRIES` / settings `startupFailureRetries`, delay via `CRETLI_STARTUP_FAILURE_RETRY_DELAY_MS`) and a `startup_failure` lockout is recorded only after every attempt fails. Does not switch Plan to Agent. Does not ack the report — use `delegation_ack` after reading it. If the start is refused for an environment reason, ask the user before running the work on local subagents instead: Cretli does not see those runs.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        plan_revision: { type: 'number' },
        history_seq: { type: 'number', description: 'Stable history seq of the source message' },
        content_hash: { type: 'string', description: 'SHA-256 of the source message text' },
        task_text: { type: 'string', description: 'Explicit task text (no history record)' },
        harness: { type: 'string' },
        credential_profile_id: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$', description: 'For a new cross-harness delegation use auto to choose the active subscription with most remaining 5h/weekly quota (weekly quota about to expire unused goes first), or an exact profile id (e.g. legacy:claude) for a requested account. Omit to keep the chat pin. Never guess a named account.' },
        model: { type: 'string', description: 'Settings-enabled model id for that harness (from model_list enabled_only=true)' },
        execution_mode: { type: 'string', description: 'Child SDK mode: plan or agent. Reviews are automatically run in agent mode so the child can inspect the project.' },
        assignment: { type: 'string', description: 'review or implement. Legacy plan maps to a plan review; implement/fix map to implement. Review requires a hard pre-exec or sandbox read-only guarantee.' },
        requested_role: {
          type: 'string',
          enum: ['plan', 'implement', 'fix', 'review'],
          description: 'Explicit work role. When assignment is omitted it is derived from requested_role=review (review) or implement/fix (implement); requested_role=plan needs an explicit assignment (implement = delegated, read-only plan authoring; review = plan review). A contradiction with assignment is refused (requested_role_conflict). A bare assignment=plan remains the legacy plan-review alias.',
        },
        requestedRole: { type: 'string', enum: ['plan', 'implement', 'fix', 'review'], description: 'Alias of requested_role.' },
        review_subject: {
          type: 'string',
          enum: ['code', 'plan', 'other'],
          description: 'What a review inspects: code, plan, or other. Pass code for a code review and plan for a plan review. Missing on a plan-mode review defaults to plan; any other missing value defaults to other (never code).',
        },
        reviewSubject: { type: 'string', enum: ['code', 'plan', 'other'], description: 'Alias of review_subject.' },
        extra_instructions: { type: 'string' },
        pick_reason: {
          type: 'string',
          maxLength: MAX_DELEGATION_PICK_REASON_LENGTH,
          description: 'Optional short justification of the model_pick that chose this executor (stored on the job and shown on the delegation card). Not part of the idempotency hash.',
        },
        pickReason: {
          type: 'string',
          maxLength: MAX_DELEGATION_PICK_REASON_LENGTH,
          description: 'Alias of pick_reason (camelCase accepted for API parity).',
        },
        allow_recheck: {
          type: 'boolean',
          description: 'Explicit, audited override of the review recheck gate. That gate refuses the SAME reviewer (same transport and base model) for the SAME review subject on unchanged material since that reviewer last produced a usable PASS/FAIL/BLOCKED verdict on the leaf; this flag bypasses that refusal for assignment=review only; pick origin, reviewer membership, read-only and every other gate still apply. Default false. The persisted allow_recheck value records that the override was REQUESTED, not that it was used: it is stored whenever the caller passes true, including non-review starts. Not part of the idempotency hash.',
        },
        allowRecheck: { type: 'boolean', description: 'Alias of allow_recheck.' },
        pick_id: {
          type: 'string',
          description: 'Optional model_pick proposal id from model_pick (pickId). It must come from this chat/project and the executor must be one of its picks; each pick slot starts at most once. Needs idempotency_key. Invalid, expired, foreign or reused links are stored as unknown/rejected and never bypass start gates; an automatic orchestrator start with such a link is refused.',
        },
        pickId: { type: 'string', description: 'Alias of pick_id.' },
        manual_source: {
          type: 'string',
          description: 'Audit text for an explicit manual choice (origin=manual) in ad-hoc chats. Allowed values: manual, user, operator, ui, settings-ui, todo-assignee; any other value is rejected as unknown. Ignored (and refused without a pick_id) in an automatic orchestrator chat.',
        },
        pick_fallback_from: {
          type: 'string',
          description: 'Optional id of an earlier delegation of this chat (same leaf) that ran on a different executor; marks this start as its fallback with its own pick slot. Unverifiable values are rejected as unknown.',
        },
        continuation_of: {
          type: 'string',
          description: 'Optional id of a COMPLETED earlier delegation of this chat on the SAME leaf, role and executor. Records an auditable continuation (pickOriginDetail=continuation) instead of a new pick; all current gates and lockouts still apply. An automatic orchestrator start needs a current pick_id or this field; manual_source never exempts it.',
        },
        idempotency_key: { type: 'string' },
        selected_skill_ids: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 32,
          description: 'Optional explicit skill IDs (registry IDs from the context picker) the child run activates. The child resolves them in its own scope and ignores IDs it cannot see; names written in task_text or extra_instructions never activate a skill.',
        },
        selectedSkillIds: { type: 'array', items: { type: 'string' }, maxItems: 32, description: 'Alias of selected_skill_ids.' },
        allow_child_delegations: {
          type: 'boolean',
          description: 'Default false. When true the child may itself start one nested delegation level (the number of nested levels is bounded by CRETLI_DELEGATION_MAX_DEPTH, default 1 = no nesting, and by whether each child passes the grant on). A child can only grant what it holds itself. Part of the idempotency hash.',
        },
        allowChildDelegations: { type: 'boolean', description: 'Alias of allow_child_delegations.' },
        leaf_id: { type: 'string', description: 'Todo leaf id for per-leaf workflow caps. When omitted, the server may infer the sole doing leaf under a todo root whose orchestrator_chat_id is this chat (leaf_source=inferred on the job).' },
        todo_id: { type: 'string', description: 'Alias of leaf_id.' },
        deadline_at: {
          type: 'string',
          description: 'Optional hard stop time for this run only (ISO-8601). Overrides the role default; the server never extends it.',
        },
        deadlineAt: { type: 'string', description: 'Alias of deadline_at.' },
        resume_rounds: { type: 'boolean', description: 'Resume after soft round cap for this leaf.' },
        max_rounds: { type: 'number', description: 'Optional bump when resume_rounds is true.' },
        confirm_flash_review: {
          type: 'boolean',
          description: 'Explicitly accept a *flash* model for assignment=review. Flash ids are excluded from reviews by default because they time out; only set this when the user asked for that exact model.',
        },
        confirm_premium_review: {
          type: 'boolean',
          description: 'Explicitly start a premium cost-tier review (tier 4+) without a pick_reason. Prefer providing pick_reason instead.',
        },
        allow_verify_failed_review: {
          type: 'boolean',
          description: 'Explicit override when the latest implement/fix on this leaf still has a failed delegation_verify for the current material.',
        },
        plan_reviewer_session_id: {
          type: 'string',
          description: 'Plan-reviewer cooperation session id from reviewer_session. Registers this plan review as one reviewer of that session; the server rejects a negative slot and a stale or closed session.',
        },
        planReviewerSessionId: { type: 'string', description: 'Alias of plan_reviewer_session_id.' },
        plan_reviewer_slot: {
          type: 'integer',
          minimum: 0,
          description: 'Reviewer slot inside the cooperation session (default 0).',
        },
        planReviewerSlot: { type: 'integer', minimum: 0, description: 'Alias of plan_reviewer_slot.' },
        plan_reviewer_phase: {
          type: 'string',
          enum: ['independent', 'exchange'],
          description: 'Cooperation phase of this start (default independent).',
        },
        planReviewerPhase: { type: 'string', enum: ['independent', 'exchange'], description: 'Alias of plan_reviewer_phase.' },
        exchange_of_delegation_id: {
          type: 'string',
          description: 'Required when plan_reviewer_phase=exchange: id of the independent plan-review delegation (same session) whose reviewer row this exchange round updates.',
        },
        exchangeOfDelegationId: { type: 'string', description: 'Alias of exchange_of_delegation_id.' },
        origin_delegation_id: { type: 'string', description: 'Alias of exchange_of_delegation_id.' },
        originDelegationId: { type: 'string', description: 'Alias of exchange_of_delegation_id.' },
      },
      required: ['harness', 'model', 'idempotency_key'],
    },
    async handler(args, context) {
      return runWithDelegationStorageRetry('delegation_start', context?.session, async () => {
        const { client, session } = context;
        requireClientMethod(client, 'startDelegation');
        const ctx = resolveCretliToolContext(session);
        const sessionChatId = String(ctx.chatId || '').trim();
        const requestedChatId = String(args?.chat_id || '').trim();
        // A session-bound caller may only start delegations as itself; otherwise a
        // child could pass its root's chat_id and inherit the root's grant.
        if (sessionChatId && requestedChatId && requestedChatId !== sessionChatId) {
          throw new CretliMcpToolError(
            MCP_BUILTIN_ERROR_CODES.CONFLICT,
            'delegation_start applies only to the calling chat; chat_id must match this session.',
          );
        }
        const chatId = requestedChatId || sessionChatId;
        const parentChat = await requireClientChat(client, {
          chatId,
          workspaceFolder: ctx.workspaceFolder,
          workspaceFile: ctx.workspaceFile,
        });
        const chatWorkspaceFolder = String(parentChat.workspaceFolder || ctx.workspaceFolder).trim();
        const revision = Number(args?.plan_revision);
        const historySeq = Number(args?.history_seq);
        const contentHash = String(args?.content_hash || '').trim();
        const taskText = String(args?.task_text || '').trim();
        const hasPlan = Number.isInteger(revision) && revision > 0;
        const hasMessage = Number.isInteger(historySeq) && historySeq > 0 && !!contentHash;
        const hasText = !!taskText;
        const sourceCount = [hasPlan, hasMessage, hasText].filter(Boolean).length;
        if (sourceCount !== 1) {
          throw new CretliMcpToolError(
            MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
            'Provide exactly one of plan_revision, history_seq+content_hash, or task_text',
          );
        }
        const sourceKind = hasText ? 'text' : hasMessage ? 'message' : 'plan';
        const harness = String(args?.harness || '').trim();
        const model = String(args?.model || '').trim();
        const idempotencyKey = String(args?.idempotency_key || '').trim();
        if (!harness || !model || !idempotencyKey) {
          throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'harness, model, and idempotency_key are required');
        }
        if (args?.credential_profile_id !== undefined &&
          (typeof args.credential_profile_id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(args.credential_profile_id))) {
          throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'Invalid credential_profile_id');
        }
        const requestedTodoId = String(args?.leaf_id ?? args?.todo_id ?? '').trim();
        if (requestedTodoId) {
          requireClientMethod(client, 'listTodos');
          const todos = await client.listTodos({
            workspaceFolder: chatWorkspaceFolder, workspaceFile: parentChat.workspaceFile || ctx.workspaceFile,
            forDelegationGuard: true,
          });
          const todosById = new Map(todos.map((item) => [String(item?.id || ''), item]));
          let currentTodo = todosById.get(requestedTodoId)
            || todos.find((item) => String(item?.id || '').startsWith(requestedTodoId))
            || null;
          const requestedAssignment = mapDelegationRoleToAssignment(args?.assignment) || args?.assignment
            || reconcileDelegationRoleAssignment({
              assignment: '',
              requestedRole: args?.requested_role ?? args?.requestedRole,
            }).assignment;
          const planAuthoring = String(args?.requested_role ?? args?.requestedRole ?? '').trim() === 'plan';
          if (currentTodo && isFeedbackDerivedTodo(todos, currentTodo)
            && !String(currentTodo.plan?.approvedAt || '').trim()
            && !planAuthoring && !['plan', 'review'].includes(String(requestedAssignment || 'implement'))) {
            throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.CONFLICT,
              'Feedback-derived todo needs its own approved plan before implementation; start a plan delegation.');
          }
          let requiresWorktree = false;
          const visitedTodoIds = new Set();
          while (currentTodo && !visitedTodoIds.has(String(currentTodo.id || ''))) {
            const currentId = String(currentTodo.id || '');
            visitedTodoIds.add(currentId);
            if (String(currentTodo.executionMode || '').trim() === 'worktree') requiresWorktree = true;
            currentTodo = todosById.get(String(currentTodo.parentId || '')) || null;
          }
          if (requiresWorktree) {
            const parent = await client.getChat({
              chatId,
              workspaceFolder: ctx.workspaceFolder,
              workspaceFile: ctx.workspaceFile,
            });
            const parentExecutionFolder = String(parent?.executionFolder || '').trim();
            if (!parentExecutionFolder || path.resolve(parentExecutionFolder) === path.resolve(ctx.workspaceFolder)) {
              throw new CretliMcpToolError(
                MCP_BUILTIN_ERROR_CODES.CONFLICT,
                'This TODO or its parent explicitly requires a worktree. Start it with todo_start (execution_mode=worktree) so the worktree is prepared and frozen on the orchestrator chat before delegation_start.',
              );
            }
          }
        }
        const pickReason = normalizeDelegationPickReason(args?.pick_reason ?? args?.pickReason);
        if (pickReason.length > MAX_DELEGATION_PICK_REASON_LENGTH) {
          throw new CretliMcpToolError(
            MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
            `pick_reason must be at most ${MAX_DELEGATION_PICK_REASON_LENGTH} characters`,
          );
        }
        const planReviewerSessionId = String(args?.plan_reviewer_session_id ?? args?.planReviewerSessionId ?? '').trim();
        const rawSlot = args?.plan_reviewer_slot ?? args?.planReviewerSlot;
        const rawPhase = args?.plan_reviewer_phase ?? args?.planReviewerPhase;
        let planReviewerSlot;
        if (rawSlot !== undefined && rawSlot !== null && rawSlot !== '') {
          planReviewerSlot = Number(rawSlot);
          if (!Number.isInteger(planReviewerSlot) || planReviewerSlot < 0) {
            throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'plan_reviewer_slot must be a non-negative integer');
          }
        }
        let planReviewerPhase;
        if (rawPhase !== undefined && rawPhase !== null && rawPhase !== '') {
          planReviewerPhase = String(rawPhase).trim().toLowerCase();
          if (!['independent', 'exchange'].includes(planReviewerPhase)) {
            throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'plan_reviewer_phase must be independent or exchange');
          }
        }
        if (!planReviewerSessionId && (planReviewerSlot !== undefined || planReviewerPhase !== undefined)) {
          throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'plan_reviewer_slot and plan_reviewer_phase require plan_reviewer_session_id');
        }
        const originCandidates = [
          args?.exchange_of_delegation_id, args?.exchangeOfDelegationId,
          args?.origin_delegation_id, args?.originDelegationId,
        ].map((v) => String(v ?? '').trim()).filter(Boolean);
        if (new Set(originCandidates).size > 1) {
          throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'exchange_of_delegation_id aliases disagree');
        }
        const exchangeOfDelegationId = originCandidates[0] || '';
        if (exchangeOfDelegationId && !planReviewerSessionId) {
          throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'exchange_of_delegation_id requires plan_reviewer_session_id');
        }
        if (planReviewerPhase === 'exchange' && !exchangeOfDelegationId) {
          throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'plan_reviewer_phase=exchange requires exchange_of_delegation_id');
        }
        const result = await client.startDelegation({
          chatId,
          workspaceFolder: ctx.workspaceFolder,
          planRevision: revision,
          credentialProfileId: args?.credential_profile_id,
          harness,
          model,
          extraInstructions: args?.extra_instructions,
          selectedSkillIds: args?.selected_skill_ids ?? args?.selectedSkillIds,
          pickReason,
          allowRecheck: args?.allow_recheck === true || args?.allowRecheck === true,
          pickId: args?.pick_id ?? args?.pickId,
          manualSource: args?.manual_source,
          pickFallbackFrom: args?.pick_fallback_from,
          continuationOf: args?.continuation_of ?? args?.continuationOf,
          allowChildDelegations: (args?.allow_child_delegations ?? args?.allowChildDelegations) === true,
          idempotencyKey,
          sourceKind,
          historySeq: hasMessage ? historySeq : undefined,
          contentHash: hasMessage || hasText ? contentHash : undefined,
          taskText: hasText ? taskText : undefined,
          executionMode: args?.execution_mode,
          assignment: mapDelegationRoleToAssignment(args?.assignment) || args?.assignment,
          requestedRole: args?.requested_role ?? args?.requestedRole ?? args?.assignment,
          reviewSubject: args?.review_subject ?? args?.reviewSubject,
          leafId: args?.leaf_id ?? args?.todo_id,
          resumeRounds: args?.resume_rounds,
          maxRounds: args?.max_rounds,
          allowFlashReview: args?.confirm_flash_review === true,
          allowPremium: args?.confirm_premium_review === true,
          allowVerifyFailedReview: args?.allow_verify_failed_review === true,
          returnWhenStarting: true,
          deadlineAt: args?.deadline_at ?? args?.deadlineAt,
          ...(planReviewerSessionId ? { planReviewerSessionId } : {}),
          ...(planReviewerSlot !== undefined ? { planReviewerSlot } : {}),
          ...(planReviewerPhase !== undefined ? { planReviewerPhase } : {}),
          ...(exchangeOfDelegationId ? { exchangeOfDelegationId } : {}),
        });
        throwIfFailed(result, 'Delegation failed');
        const row = result.delegation;
        // `review_uncertified` is the value stored at the first start; the live
        // evaluation of the current adapter is informational only.
        const summary = summarizeDelegation(row);
        const reviewUncertifiedNow = result.reviewUncertified === true;
        const warning = reviewUncertifiedNow
          ? '\nWARNING review_uncertified_now=true (current adapter): this review started without a hard pre-exec or sandbox read-only guarantee (CRETLI_DELEGATION_REVIEW_ALLOW_UNCERTIFIED=1). Event abort is not a write block.'
          : '';
        const queued = result.queued === true;
        const queueNote = queued && result.queueConflict
          ? ` (queued: parent slot held by ${String(result.queueConflict.code || '')})`
          : '';
        return mcpToolResult(
          `${result.replayed ? 'Replayed' : 'Started'} delegation ${row.id} status=${row.status} child=${row.childChatId || '-'}${row.executor?.credentialProfileId ? ' profile=' + row.executor.credentialProfileId : ''}${queueNote}${warning}`,
          {
            ...summary,
            credential_profile_id: row.executor?.credentialProfileId || null,
            replayed: result.replayed === true,
            ...describeModelResolution(model, row.executor?.model || model),
            review_uncertified: summary.review_uncertified,
            review_uncertified_now: reviewUncertifiedNow,
            queued,
            queue_conflict: result.queueConflict || null,
            ...(result.leafId ? { leaf_id: result.leafId, leaf_source: result.leaf_source } : {}),
            ...(result.warning ? { warning: result.warning } : {}),
          },
        );
      });
    },
  },
  {
    name: 'reviewer_session',
    readOnly: false,
    description: 'Create or reuse a plan-reviewer cooperation session for a todo (current plan revision, coordinator = the calling chat). Pass the returned session id as plan_reviewer_session_id (with plan_reviewer_slot / plan_reviewer_phase) on delegation_start for each plan reviewer. Does not start a reviewer and never approves a plan.',
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string', description: 'Full todo id or a unique id prefix of at least 8 characters.' },
        cooperation_mode: {
          type: 'string',
          enum: ['independent', 'collaborative', 'exchange'],
          description: 'Cooperation mode (default independent).',
        },
      },
      required: ['todo_id'],
    },
    async handler(args, { client, session }) {
      requireClientMethod(client, 'ensurePlanReviewerSession');
      requireClientMethod(client, 'listTodos');
      const ctx = resolveCretliToolContext(session);
      const coordinatorChatId = String(ctx.chatId || '').trim();
      if (!coordinatorChatId) {
        throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, `reviewer_session requires a calling chat. ${NO_CALLING_CHAT_HINT}`);
      }
      const rawMode = String(args?.cooperation_mode ?? '').trim();
      if (rawMode && !['independent', 'collaborative', 'exchange'].includes(rawMode.toLowerCase())) {
        throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'cooperation_mode must be independent, collaborative or exchange');
      }
      const resolution = await resolveTodoIdOrPrefix(client, ctx, args?.todo_id);
      if (!resolution.ok) throw todoIdResolutionError(args?.todo_id, /** @type {any} */ (resolution));
      const result = await client.ensurePlanReviewerSession({
        todoId: resolution.item.id,
        workspaceFolder: ctx.workspaceFolder,
        coordinatorChatId,
        cooperationMode: rawMode ? rawMode.toLowerCase() : 'independent',
      });
      if (!result || result.ok === false || !result.session) {
        const code = result?.code === 'not_found'
          ? MCP_BUILTIN_ERROR_CODES.NOT_FOUND
          : result?.code === 'validation'
            ? MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR
            : MCP_BUILTIN_ERROR_CODES.CONFLICT;
        throw new CretliMcpToolError(code, String(result?.error || 'Plan reviewer session failed'));
      }
      const row = result.session;
      return mcpToolResult(
        `Plan reviewer session ${row.id} phase=${row.phase || 'independent'} mode=${row.cooperationMode || 'independent'}`,
        { session: row, session_id: row.id },
      );
    },
  },
  {
    name: 'delegation_cancel',
    readOnly: false,
    description: 'Request cancellation. Status cancelling means stop was requested, not that the run has ended. Only the chat that started the job (or the tree root chat) may cancel it, so a child can cancel its own subtree but never an ancestor or a sibling branch. With tree=true the whole subtree under delegation_id is cancelled, descendants before ancestors, idempotently.',
    inputSchema: {
      type: 'object',
      properties: {
        delegation_id: { type: 'string' },
        tree: { type: 'boolean', description: 'Cancel the delegation and all of its descendants.' },
        chat_id: { type: 'string', description: 'Optional; must equal the calling chat.' },
      },
      required: ['delegation_id'],
    },
    async handler(args, { client, session }) {
      requireClientMethod(client, 'cancelDelegation');
      const ctx = resolveCretliToolContext(session);
      const delegationId = String(args?.delegation_id || '').trim();
      if (!delegationId) {
        throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'delegation_id is required');
      }
      if (args?.tree === true) {
        const viewer = requireTreeViewerChat(session, args?.chat_id);
        const target = await client.getDelegation({
          delegationId,
          workspaceFolder: ctx.workspaceFolder,
        });
        if (!target) {
          throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.NOT_FOUND, `Delegation not found: ${delegationId}`);
        }
        if (!canChatCancelDelegationTree(target, viewer.chatId)) {
          throw new CretliMcpToolError(
            MCP_BUILTIN_ERROR_CODES.OUT_OF_SCOPE,
            'Tree cancel is limited to jobs started by the calling chat (or its tree root chat).',
          );
        }
        const summary = await client.cancelDelegation({
          delegationId,
          workspaceFolder: ctx.workspaceFolder,
          tree: true,
          chatId: viewer.chatId,
        });
        if (summary?.ok === false && summary.status !== 207) throwIfFailed(summary, 'Cancel tree failed');
        const failedCount = Array.isArray(summary?.failed) ? summary.failed.length : 0;
        return mcpToolResult(
          `Cancel tree ${delegationId}: cancelled=${summary.cancelled} cancelling=${summary.cancelling} pending=${summary.pending} already_terminal=${summary.already_terminal} failed=${failedCount}`,
          {
            delegation_id: delegationId,
            tree: true,
            total: summary.total,
            cancelled: summary.cancelled,
            already_terminal: summary.already_terminal,
            cancelling: summary.cancelling,
            pending: summary.pending,
            failed: summary.failed || [],
            nodes: summary.nodes || [],
          },
        );
      }
      // A session chat is known for MCP callers: it must own the job, so a
      // child cannot stop an ancestor's or a sibling's job.
      const sessionChatId = String(ctx.chatId || '').trim();
      const requestedChatId = String(args?.chat_id || '').trim();
      if (requestedChatId && sessionChatId && requestedChatId !== sessionChatId) {
        throw new CretliMcpToolError(
          MCP_BUILTIN_ERROR_CODES.CONFLICT,
          'Cancel applies only to the calling chat.',
        );
      }
      if (sessionChatId) {
        const target = await client.getDelegation({
          delegationId,
          workspaceFolder: ctx.workspaceFolder,
        });
        if (!target) {
          throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.NOT_FOUND, `Delegation not found: ${delegationId}`);
        }
        if (!canChatCancelDelegationTree(target, sessionChatId)) {
          throw new CretliMcpToolError(
            MCP_BUILTIN_ERROR_CODES.OUT_OF_SCOPE,
            'Cancel is limited to jobs started by the calling chat (or its tree root chat).',
          );
        }
      }
      const result = await client.cancelDelegation({
        delegationId,
        workspaceFolder: ctx.workspaceFolder,
        chatId: sessionChatId || undefined,
      });
      throwIfFailed(result, 'Cancel failed');
      const row = result.delegation;
      const pending = result.pending === true;
      return mcpToolResult(
        pending
          ? `Cancel requested for ${row.id}; run may still be stopping.`
          : `Delegation ${row.id} status=${row.status}`,
        { ...summarizeDelegation(row), pending },
      );
    },
  },
  {
    name: 'delegation_stop_ok',
    readOnly: false,
    description: 'Canonical name: delegation_stop_ok (formerly delegation_confirm_stop). Release the parent delegation slot after cancel_unconfirmed: the executor stop was not confirmed before the deadline and slotHeldBy stays cancel_unconfirmed until a human (or orchestrator with confirmation=true) acknowledges the run is dead. Only applies to that slot state; only the parent chat that started the job may call this. Mirrors POST /api/delegations/:id/confirm-stop.',
    inputSchema: {
      type: 'object',
      properties: {
        delegation_id: { type: 'string' },
        confirmation: {
          type: 'boolean',
          description: 'Must be true — explicit acknowledgment that the child run is stopped.',
        },
        note: { type: 'string', description: 'Optional changelog note (max practical length ~500).' },
      },
      required: ['delegation_id', 'confirmation'],
    },
    async handler(args, { client, session }) {
      requireClientMethod(client, 'confirmDelegationStop');
      const ctx = resolveCretliToolContext(session);
      const delegationId = String(args?.delegation_id || '').trim();
      if (!delegationId) {
        throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'delegation_id is required');
      }
      const confirmed = args?.confirmation === true
        || String(args?.confirmation || '').trim().toLowerCase() === 'true';
      if (!confirmed) {
        throw new CretliMcpToolError(
          MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
          'confirmation=true is required',
        );
      }
      const result = await client.confirmDelegationStop({
        delegationId,
        workspaceFolder: ctx.workspaceFolder,
        confirmation: true,
        note: String(args?.note || '').trim(),
      });
      throwIfFailed(result, 'Confirm stop failed');
      const row = result.delegation;
      const summary = summarizeDelegation(row);
      return mcpToolResult(
        `Delegation ${row.id} slot released (confirm-stop) status=${row.status} slot_occupied=${summary.slot_occupied}`,
        summary,
      );
    },
  },
  {
    name: 'delegation_rate',
    readOnly: false,
    description: 'Rate a finished delegation job as its parent chat (stars 1-5). Terminal jobs only; the calling session must be the job parent (a child chat is rejected) and a parent cannot rate a job on its own base model. Ratings are immutable per (job, rater): an identical replay succeeds, a changed payload is CONFLICT. Optional tags are telemetry only. Tag rubric: a critical tag (missed_bug, false_positive, scope_creep, too_slow) is only accepted at score 1-3, and `great` only at 4-5 — a review whose FAIL was real is score 5 with `caught_bug`, never `missed_bug`; a contradictory mix is rejected with `contradictory_rating`. Ratings are autonomous: rate every terminal job you read; they feed model ranking (`model_pick` observed quality).',
    inputSchema: {
      type: 'object',
      properties: {
        delegation_id: { type: 'string' },
        score: {
          type: 'number',
          description: `Integer ${DELEGATION_RATING_MIN_SCORE}..${DELEGATION_RATING_MAX_SCORE} (${DELEGATION_RATING_MAX_SCORE} = best).`,
        },
        tags: {
          type: 'array',
          items: { type: 'string', enum: [...DELEGATION_RATING_TAGS] },
          description: 'Optional allow-listed telemetry tags (max 5, de-duplicated). missed_bug/false_positive/scope_creep/too_slow require score 1-3; great requires score 4-5; a review that correctly caught a real bug is caught_bug.',
        },
        note: {
          type: 'string',
          maxLength: MAX_DELEGATION_RATING_NOTE_LENGTH,
          description: `Optional short note (max ${MAX_DELEGATION_RATING_NOTE_LENGTH} characters).`,
        },
      },
      required: ['delegation_id', 'score'],
    },
    async handler(args, { client, session }) {
      requireClientMethod(client, 'rateDelegation');
      const ctx = resolveCretliToolContext(session);
      const sessionChatId = String(ctx.chatId || '').trim();
      if (!sessionChatId) {
        throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'chat_id is required');
      }
      const chat = await requireClientChat(client, {
        chatId: sessionChatId,
        workspaceFolder: ctx.workspaceFolder,
        workspaceFile: ctx.workspaceFile,
      });
      if (String(chat.delegationParentChatId || '').trim()) {
        throw new CretliMcpToolError(
          MCP_BUILTIN_ERROR_CODES.CONFLICT,
          'Only the parent chat of a job can rate it.',
        );
      }
      const delegationId = String(args?.delegation_id || '').trim();
      if (!delegationId) {
        throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'delegation_id is required');
      }
      const row = await client.getDelegation({
        delegationId,
        workspaceFolder: ctx.workspaceFolder,
      });
      if (!row) {
        throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.NOT_FOUND, `Delegation not found: ${delegationId}`);
      }
      if (!canChatControlDelegation(row, chat.id)) {
        throw new CretliMcpToolError(
          MCP_BUILTIN_ERROR_CODES.OUT_OF_SCOPE,
          'delegation_rate is limited to jobs started by this parent chat.',
        );
      }
      if (!isTerminalDelegationStatus(row.status)) {
        throw new CretliMcpToolError(
          MCP_BUILTIN_ERROR_CODES.CONFLICT,
          'Only a finished job can be rated.',
        );
      }
      const tags = Array.isArray(args?.tags) ? args.tags.map((tag) => String(tag ?? '')) : undefined;
      // The rater is fixed by this transport: never read it from the arguments.
      const result = await client.rateDelegation({
        delegationId,
        chatId: chat.id,
        workspaceFolder: ctx.workspaceFolder,
        score: args?.score,
        tags,
        note: args?.note,
      });
      throwIfFailed(result, 'Rating failed');
      const rating = result.rating || {};
      const replayed = result.replayed === true;
      const tagList = Array.isArray(rating.tags) && rating.tags.length > 0
        ? ` tags=${rating.tags.join(',')}`
        : '';
      return mcpToolResult(
        `${replayed ? 'Replayed' : 'Rated'} delegation ${delegationId} rater=parent score=${rating.score ?? ''}${tagList}`,
        {
          delegation_id: delegationId,
          rater: 'parent',
          score: rating.score ?? null,
          tags: Array.isArray(rating.tags) ? rating.tags : [],
          note: String(rating.note || ''),
          replayed,
        },
      );
    },
  },
  {
    name: 'delegation_ack',
    readOnly: false,
    description: 'Acknowledge a report you have read as its parent chat, clearing the `unverified` flag the terminal report carries. Terminal jobs only (`completed`, `failed`, `interrupted`); a running job is returned unchanged with `skipped: true`. The calling session must be the job parent (a child chat is rejected). `reason=reviewed` (default) only dismisses the card; `reason=accepted` records an explicit acceptance, but from this tool it never produces the todo review state `manual` and does not count as `manualAccepted`. The acceptance actor is derived from the channel: only an authenticated human card channel counts as `manualAccepted`, while an MCP/in-process/widget accept is an agent/unknown channel and does not. Does not rate the job and does not start a child.',
    inputSchema: {
      type: 'object',
      properties: {
        delegation_id: { type: 'string' },
        reason: {
          type: 'string',
          enum: [...DELEGATION_ACK_REASONS],
          description: 'reviewed (default) = the parent read the report; accepted = the parent accepts the cycle.',
        },
      },
      required: ['delegation_id'],
    },
    async handler(args, context) {
      return runWithDelegationStorageRetry('delegation_ack', context?.session, async () => {
        const { client, session } = context;
        requireClientMethod(client, 'acknowledgeDelegation');
        const ctx = resolveCretliToolContext(session);
        const sessionChatId = String(ctx.chatId || '').trim();
        if (!sessionChatId) {
          throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'chat_id is required');
        }
        const chat = await requireClientChat(client, {
          chatId: sessionChatId,
          workspaceFolder: ctx.workspaceFolder,
          workspaceFile: ctx.workspaceFile,
        });
        if (String(chat.delegationParentChatId || '').trim()) {
          throw new CretliMcpToolError(
            MCP_BUILTIN_ERROR_CODES.CONFLICT,
            'Only the parent chat of a job can acknowledge it.',
          );
        }
        const delegationId = String(args?.delegation_id || '').trim();
        if (!delegationId) {
          throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'delegation_id is required');
        }
        const reason = String(args?.reason || 'reviewed').trim() || 'reviewed';
        if (!DELEGATION_ACK_REASONS.includes(reason)) {
          throw new CretliMcpToolError(
            MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
            `reason must be one of: ${DELEGATION_ACK_REASONS.join(', ')}.`,
          );
        }
        const row = await client.getDelegation({
          delegationId,
          workspaceFolder: ctx.workspaceFolder,
        });
        if (!row) {
          throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.NOT_FOUND, `Delegation not found: ${delegationId}`);
        }
        if (!canChatControlDelegation(row, chat.id)) {
          throw new CretliMcpToolError(
            MCP_BUILTIN_ERROR_CODES.OUT_OF_SCOPE,
            'delegation_ack is limited to jobs started by this parent chat.',
          );
        }
        // The rater rule of `delegation_rate` applies here too: this transport is
        // the parent channel, so `reason` never comes from a stored record.
        const result = await client.acknowledgeDelegation({
          delegationId,
          chatId: chat.id,
          workspaceFolder: ctx.workspaceFolder,
          reason,
        });
        throwIfFailed(result, 'Acknowledge failed');
        const next = result.delegation || row;
        const skipped = result.skipped === true;
        return mcpToolResult(
          `${skipped ? 'Ack skipped' : 'Acknowledged'} delegation ${delegationId} status=${next.status} reason=${next.acknowledgedReason || ''} unverified=${next.unverified !== false}`,
          {
            ...summarizeDelegation(next),
            acknowledged_reason: String(next.acknowledgedReason || ''),
            acknowledged_at: String(next.acknowledgedAt || ''),
            skipped,
          },
        );
      });
    },
  },
  {
    name: 'todo_takeover',
    readOnly: false,
    description: 'Take over orchestration of a todo subtree from its previous orchestrator chat: moves delegation controller, per-leaf workflow state, queued mailbox reports and the todo orchestrator to this chat in recoverable steps. Refused while the previous chat has a live run (unless force_unavailable=true), while a Watcher cycle is active, or when the subtree has other local owners. The same idempotency_key returns the same result.',
    inputSchema: {
      type: 'object',
      properties: {
        todo_id: { type: 'string' },
        idempotency_key: { type: 'string' },
        reason: { type: 'string' },
        force_unavailable: { type: 'boolean' },
        scope: { type: 'string', enum: ['subtree', 'all'] },
      },
      required: ['todo_id', 'idempotency_key'],
    },
    async handler(args, { client, session }) {
      requireClientMethod(client, 'orchestrationTakeover');
      const ctx = resolveCretliToolContext(session);
      const chatId = String(ctx.chatId || '').trim();
      if (!chatId) {
        throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'chat_id is required');
      }
      const todoId = String(args?.todo_id || '').trim();
      const idempotencyKey = String(args?.idempotency_key || '').trim();
      if (!todoId || !idempotencyKey) {
        throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'todo_id and idempotency_key are required');
      }
      const result = await client.orchestrationTakeover({
        chatId,
        workspaceFolder: ctx.workspaceFolder,
        todoId,
        idempotencyKey,
        reason: String(args?.reason || ''),
        forceUnavailable: args?.force_unavailable === true,
        scope: args?.scope,
      });
      throwIfFailed(result, 'Takeover failed');
      return mcpToolResult(
        `Takeover ${result.takeover_id} from=${result.from} to=${result.to} replayed=${result.replayed === true}`,
        result,
      );
    },
  },
  {
    name: 'delegation_reply',
    readOnly: false,
    description: 'Send a message from this executor chat to the communication parent. chat_id if passed must be this chat. Sidebar grouping is ignored. Does not mark the job reviewed.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        delegation_id: { type: 'string' },
        history_seq: { type: 'number' },
        content_hash: { type: 'string' },
        message_text: { type: 'string' },
        idempotency_key: { type: 'string' },
        reply_kind: { type: 'string', description: 'progress, question, or final_report' },
        attempt_id: { type: 'string', description: 'Executing attempt. Compared with the live run; not taken from the job record alone.' },
        run_id: { type: 'string', description: 'Executing run id. Compared with the live run.' },
        verdict: { type: 'string', enum: ['PASS', 'FAIL', 'BLOCKED'], description: 'Review verdict; keep any VERDICT text line consistent with this field.' },
        task_outcome: { type: 'string', description: 'success, failure, blocked, or unspecified' },
      },
      required: ['idempotency_key'],
    },
    async handler(args, { client, session }) {
      requireClientMethod(client, 'replyDelegation');
      const ctx = resolveCretliToolContext(session);
      const sessionChatId = String(ctx.chatId || '').trim();
      if (!sessionChatId) {
        throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'chat_id is required');
      }
      const requestedChatId = String(args?.chat_id || '').trim();
      if (requestedChatId && requestedChatId !== sessionChatId) {
        throw new CretliMcpToolError(
          MCP_BUILTIN_ERROR_CODES.CONFLICT,
          'delegation_reply chat_id must be this chat. You cannot reply as another executor.',
        );
      }
      const chatId = sessionChatId;
      await requireClientChat(client, {
        chatId,
        workspaceFolder: ctx.workspaceFolder,
        workspaceFile: ctx.workspaceFile,
      });
      const idempotencyKey = String(args?.idempotency_key || '').trim();
      if (!idempotencyKey) {
        throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'idempotency_key is required');
      }
      const historySeq = Number(args?.history_seq);
      const messageText = String(args?.message_text || '').trim();
      const contentHash = String(args?.content_hash || '').trim();
      const hasSeq = Number.isInteger(historySeq) && historySeq > 0;
      if (hasSeq === !!messageText) {
        throw new CretliMcpToolError(
          MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
          'Provide exactly one of history_seq+content_hash or message_text',
        );
      }
      if (hasSeq && !contentHash) {
        throw new CretliMcpToolError(
          MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
          'content_hash is required with history_seq',
        );
      }
      const result = await client.replyDelegation({
        chatId,
        workspaceFolder: ctx.workspaceFolder,
        body: hasSeq ? undefined : messageText,
        historySeq: hasSeq ? historySeq : undefined,
        contentHash: hasSeq ? contentHash : undefined,
        idempotencyKey,
        delegationId: args?.delegation_id,
        replyKind: args?.reply_kind,
        // Only an explicit claim is a client fence; the session snapshot may
        // still name the previous round of a reused reviewer chat and travels
        // separately as a fallback.
        attemptId: args?.attempt_id,
        runId: args?.run_id,
        sessionAttemptId: session?.attemptId,
        sessionRunId: session?.runId,
        // Per-call identity proven by the bridge token; absent for tokens
        // minted without claims, which keep the session-snapshot fallback.
        callAttemptId: session?.callProvenance?.attemptId,
        callDelegationId: session?.callProvenance?.delegationId,
        verdict: args?.verdict,
        taskOutcome: args?.task_outcome,
      });
      throwIfFailed(result, 'Reply failed');
      const row = result.message;
      return mcpToolResult(
        `${result.replayed ? 'Replayed' : 'Queued'} reply ${row.id} status=${row.status} to=${row.toChatId}`,
        {
          id: row.id,
          status: row.status,
          from_chat_id: row.fromChatId,
          to_chat_id: row.toChatId,
          delegation_id: row.delegationId || '',
          attempt_id: row.delegationAttemptId || '',
          delivery: row.delivery || '',
          replayed: result.replayed === true,
        },
      );
    },
  },
  {
    name: 'delegation_inbox',
    readOnly: true,
    description: 'List mailbox messages for a chat (queued and delivered). Sidebar grouping does not change the recipient. Pass id to page the full body; list previews are 240 characters and may omit VERDICT. Use delegation_show for the report. Pass scope=all to read another project.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        id: { type: 'string', description: 'Optional mailbox message id. Pages the full body with cursor.' },
        status: { type: 'string' },
        limit: { type: 'number' },
        cursor: { type: 'string' },
        scope: { type: 'string', description: 'workspace (default) or all.' },
      },
    },
    async handler(args, { client, session }) {
      requireClientMethod(client, 'listMailbox');
      const ctx = resolveCretliToolContext(session);
      const chatId = String(args?.chat_id || ctx.chatId || '').trim();
      const scope = normalizeMcpChatScope(args?.scope);
      const chat = await requireClientChat(client, {
        chatId,
        workspaceFolder: ctx.workspaceFolder,
        workspaceFile: ctx.workspaceFile,
        .../** @type {any} */ ({ skipWorkspace: scope === 'all' }),
      });
      const wantedId = String(args?.id || '').trim();
      const status = String(args?.status || '').trim();
      const rows = await client.listMailbox({
        chatId: chat.id,
        workspaceFolder: ctx.workspaceFolder,
        .../** @type {any} */ ({ skipWorkspace: scope === 'all' }),
      });
      const filtered = rows.filter((row) => {
        if (wantedId && String(row.id) !== wantedId) return false;
        if (status && String(row.status) !== status) return false;
        return true;
      });
      if (wantedId) {
        const row = filtered[0];
        if (!row) {
          return mcpToolResult('(empty mailbox)', { items: [], next_cursor: '' });
        }
        const revision = `${row.id}:body:${hashDetail(row.body || '')}`;
        const page = paginateDetail(row.body || '', { cursor: args?.cursor, revision, field: 'body' });
        // Paging the full body of a final_report is also a parent read: record
        // delivery so the queued push does not repeat the same report.
        if (
          !String(args?.cursor || '').trim()
          && String(row.kind || '') === 'reply'
          && String(row.replyKind || '') === 'final_report'
          && String(row.toChatId || '') === String(ctx.chatId || '')
          && String(chat.id || '') === String(ctx.chatId || '')
        ) {
          markDelegationReportReadByParent(row.delegationId);
        }
        const item = {
          id: row.id,
          kind: row.kind,
          status: row.status,
          from_chat_id: row.fromChatId,
          to_chat_id: row.toChatId,
          delegation_id: row.delegationId || '',
          delivery: row.delivery || '',
          body: page.text,
          truncated: page.truncated,
          next_cursor: page.next_cursor,
          verdict: parseDelegationVerdict(row.body || ''),
        };
        return mcpToolResult(
          `${row.status}  ${row.kind}  ${row.id}${page.truncated ? `\ntruncated=true next_cursor=${page.next_cursor}` : ''}\n${page.text}`,
          { items: [item], next_cursor: page.next_cursor },
        );
      }
      const page = paginateList(filtered, args);
      const items = page.items.map((row) => {
        const preview = truncateText(row.body || '', 240);
        return {
          id: row.id,
          kind: row.kind,
          status: row.status,
          from_chat_id: row.fromChatId,
          to_chat_id: row.toChatId,
          delegation_id: row.delegationId || '',
          delivery: row.delivery || '',
          body_preview: preview.text,
          truncated: preview.truncated,
          verdict: parseDelegationVerdict(row.body || ''),
        };
      });
      const text = items.length === 0
        ? '(empty mailbox)'
        : items.map((row) => `${row.status}  ${row.kind}  ${row.id}`).join('\n');
      return mcpToolResult(text, { items, next_cursor: page.next_cursor });
    },
  },
  {
    name: 'workflow_show',
    readOnly: true,
    description: `${mcpBuiltinToolDescriptionCanonicalPrefix('workflow_show', 'delegation_workflow_show')}Show durable parent-loop state (role, round, implementer, verdict, stop reason, deadline). The parent still starts each child; this is not a server sequencer.`,
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string', description: 'Defaults to the calling chat.' },
        leaf_id: { type: 'string', description: 'Todo leaf id for per-leaf loop state (optional; chat-wide when omitted).' },
        todo_id: { type: 'string', description: 'Alias of leaf_id.' },
      },
    },
    async handler(args, { client, session }) {
      requireClientMethod(client, 'getDelegationWorkflow');
      const { ctx, chat } = await requireWorkflowParentChat(client, session, args?.chat_id);
      const leafId = args?.leaf_id ?? args?.todo_id;
      const row = await client.getDelegationWorkflow({
        chatId: chat.id,
        workspaceFolder: ctx.workspaceFolder,
        leafId,
      });
      if (!row) {
        return mcpToolResult('No workflow state for this chat.', { chat_id: chat.id, workflow: null, loop: [] });
      }
      /** @type {ReturnType<typeof buildDelegationLoopReport>} */
      let loopLeaves = [];
      let loopLine = '';
      if (typeof client.listDelegations === 'function') {
        try {
          const delegationRows = await client.listDelegations({
            chatId: chat.id,
            workspaceFolder: ctx.workspaceFolder,
          });
          loopLeaves = buildDelegationLoopReport({
            rows: Array.isArray(delegationRows) ? delegationRows : [],
            workflows: loadDelegationWorkflows(),
            parentChatId: chat.id,
            leafId: String(leafId || '').trim(),
          });
          loopLine = formatDelegationLoopSummaryLine(
            /** @type {any} */ (loopLeaves[0] || loopLeaves.find((entry) => String(entry.leafId || '') === String(row.leafId || '').trim())),
          );
        } catch {
          loopLeaves = [];
          loopLine = '';
        }
      }
      const text = [
        `workflow parent=${row.parentChatId} role=${row.role || '-'} round=${row.round}/${row.maxRounds}`,
        `verdict=${row.lastVerdict} stop=${row.stopReason || '-'} role_model=${row.lastModel || '-'} implementer=${row.lastImplementer || '-'} reviewer=${row.lastReviewer || '-'}`,
        `deadline=${row.deadlineAt || '-'} material=${row.materialRevision || '-'} same_fail=${row.consecutiveSameFail}`,
        `budget_tokens=${row.budgetTokens || '-'} budget_cost_usd=${row.budgetCostUsd || '-'}`,
        loopLine,
      ].filter(Boolean).join('\n');
      return mcpToolResult(text, { chat_id: chat.id, workflow: row, loop: loopLeaves });
    },
  },
  {
    name: 'workflow_update',
    readOnly: false,
    description: `${mcpBuiltinToolDescriptionCanonicalPrefix('workflow_update', 'delegation_workflow_update')}Write per-leaf parent-loop state so a restart does not reset rounds. Optional deadline/max_rounds/budget_tokens/budget_cost_usd/material_revision. resume_rounds lifts the soft round gate (bump max_rounds or grant one cycle automatically). Cost/token budgets are enforced only when the usage ledger measured spend at/above the cap. Pass idempotency_key per review event; replaying any previously applied key with the same params is a no-op, the same key with different params is CONFLICT. Only review updates count toward same_findings; changing role to fix/implement carries the last verdict without recording another review. A second distinct identical FAIL review with material unchanged since the last FAIL review sets stop_reason=same_findings. Does not start a child.`,
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string' },
        leaf_id: { type: 'string', description: 'Todo leaf id for per-leaf loop state (optional; chat-wide when omitted).' },
        todo_id: { type: 'string', description: 'Alias of leaf_id.' },
        role: { type: 'string', description: 'Current workflow role. A fix/implement role transition does not count as a review event.' },
        resume_rounds: { type: 'boolean', description: 'Clear soft round cap and continue after workflow_rounds_exhausted.' },
        round: { type: 'number' },
        max_rounds: { type: 'number' },
        last_implementer: { type: 'string' },
        last_model: { type: 'string', description: 'Model used for the current or most recently recorded workflow role.' },
        last_reviewer: { type: 'string' },
        findings_text: { type: 'string', description: 'Review findings to feed the fix-loop [REGRESSION GATE] for the next review. When omitted on a FAIL, findings are derived from report_text so the gate and same_findings still work.' },
        findings_hash: { type: 'string' },
        last_verdict: { type: 'string', description: 'Verdict for a review event. Omit when updating the role so a previous verdict is not re-recorded.' },
        report_text: { type: 'string', description: 'Full child report. On a FAIL it is the fallback source of findings for the [REGRESSION GATE] and same_findings when findings_text is not passed.' },
        fanout_verdicts: { type: 'array', items: { type: 'string' } },
        stop_reason: { type: 'string' },
        clear_stop: { type: 'boolean' },
        deadline_at: { type: 'string', description: 'Per-leaf time budget (ISO-8601). Past deadline blocks starts and requests cancel for that leaf only.' },
        budget_tokens: { type: 'number', description: 'Per-leaf token budget. Enforced only when the usage ledger measured spend at/above the cap.' },
        budget_cost_usd: { type: 'number', description: 'Per-leaf USD budget. Enforced only when the usage ledger measured spend at/above the cap.' },
        tree_budget_tokens: { type: 'number', description: 'Shared token budget for the whole delegation tree (root chat only; inherited by descendants). Enforced only when the usage ledger measured spend at/above the cap; blocks further starts with tree_budget_exceeded.' },
        tree_budget_usd: { type: 'number', description: 'Shared USD budget for the whole delegation tree (root chat only; inherited by descendants). Enforced only when the usage ledger measured spend at/above the cap.' },
        material_revision: { type: 'string', description: 'Code/artifact revision. A second distinct FAIL with the same findings_hash and the same material as the last FAIL review sets same_findings.' },
        idempotency_key: { type: 'string', description: 'Stable per review/event. Replay of any previously applied key with the same params is a no-op.' },
        rejected_findings: {
          type: 'array',
          description: 'Findings you reject, by canonical key from the [FINDING KEYS] table. Recorded in the server findings ledger as outcome=rejected (actor=orchestrator). Part of the idempotency fingerprint.',
          items: {
            type: 'object',
            properties: {
              key: { type: 'string' },
              reason: { type: 'string', enum: ['false_positive', 'wont_fix', 'duplicate', 'out_of_scope_elsewhere'] },
              note: { type: 'string' },
            },
            required: ['key', 'reason'],
          },
        },
      },
    },
    async handler(args, { client, session }) {
      requireClientMethod(client, 'updateDelegationWorkflow');
      const { ctx, chat } = await requireWorkflowParentChat(client, session, args?.chat_id, { write: true });
      const result = await client.updateDelegationWorkflow({
        chatId: chat.id,
        workspaceFolder: ctx.workspaceFolder,
        leafId: args?.leaf_id ?? args?.todo_id,
        role: args?.role,
        resumeRounds: args?.resume_rounds,
        round: args?.round,
        maxRounds: args?.max_rounds,
        lastImplementer: args?.last_implementer,
        lastModel: args?.last_model,
        lastReviewer: args?.last_reviewer,
        findingsText: args?.findings_text,
        findingsHash: args?.findings_hash,
        lastVerdict: args?.last_verdict,
        reportText: args?.report_text,
        fanoutVerdicts: args?.fanout_verdicts,
        stopReason: args?.stop_reason,
        clearStop: args?.clear_stop === true,
        deadlineAt: args?.deadline_at,
        budgetTokens: args?.budget_tokens,
        budgetCostUsd: args?.budget_cost_usd,
        treeBudgetTokens: args?.tree_budget_tokens,
        treeBudgetCostUsd: args?.tree_budget_usd,
        materialRevision: args?.material_revision,
        idempotencyKey: args?.idempotency_key,
        rejectedFindings: args?.rejected_findings,
      });
      throwIfFailed(result, 'Workflow update failed');
      const row = result.workflow || result;
      const replayed = result.replayed === true || row.replayed === true;
      return mcpToolResult(
        `workflow parent=${row.parentChatId} role=${row.role || '-'} round=${row.round}/${row.maxRounds} verdict=${row.lastVerdict} stop=${row.stopReason || '-'}`,
        { chat_id: chat.id, workflow: row, replayed },
      );
    },
  },
]);
