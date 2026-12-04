/**
 * Compact initial prompts for chats linked to a Todo item.
 */
import { resolveTodoTrack } from './todo-track.js';

import { resolveEffectivePhases } from './watcher-phases.js';
import { formatTodoRef } from './todo-ref.js';
import { resolveProjectPath } from './runtime-paths.js';
import { buildTodoTrackReviewInstruction, buildReviewerPoolInstruction, FEEDBACK_UNTRUSTED_RULE } from './todo-execution-prompt.js';

/**
 * Reviewer policies worth a prompt line: anything but the all-default
 * (automatic, fresh) case, so default prompts stay unchanged.
 *
 * @param {{ reviewerPolicies?: Record<string, any>[] }} options
 * @returns {Record<string, any>[]}
 */
function reviewerPolicyList(options) {
  return (Array.isArray(options?.reviewerPolicies) ? options.reviewerPolicies : [])
    .some((p) => p && (p.selection === 'fixed_pair' || (p.session && p.session !== 'fresh')))
    ? options.reviewerPolicies
    : [];
}

/** @param {{ workPolicies?: Record<string, any>[] }} options */
function workPolicyList(options) {
  return Array.isArray(options?.workPolicies) ? options.workPolicies : [];
}

/**
 * Human approval on an ancestor (`findApprovedPlanAncestor`) opens the plan gate
 * of the whole subtree, like `lib/todo-tree.js`; a node then needs no own approval.
 *
 * @param {any} options
 * @returns {{ id: string, title: string } | null}
 */
function readApprovedAncestor(options) {
  const ancestor = options?.approvedAncestor;
  const id = String(ancestor?.id || '').trim();
  return id ? { id, title: String(ancestor.title || '').slice(0, 120) } : null;
}

/** Build a bounded pointer to the live todo instead of copying its saved material. */
function buildTodoStartContext(todo, chatId, options = {}) {
  const hasPlan = !!String(todo?.plan?.markdown || '').trim();
  const isApproved = hasPlan && !!String(todo?.plan?.approvedAt || '').trim();
  const ancestor = readApprovedAncestor(options);
  const ownPlan = hasPlan ? (isApproved ? 'saved and approved' : 'saved, not approved') : 'none yet';
  return [
    `TODO (id: ${todo?.id || ''}):`,
    `Title: ${String(todo?.title || '').slice(0, 240)}`,
    `Status: ${todo?.status || 'idea'}`,
    `Plan: ${ownPlan}`,
    ...(ancestor && !isApproved
      ? [`Plan gate: open - the plan of ancestor ${ancestor.id} ("${ancestor.title}") is approved by a human, which covers this todo; it needs no own plan approval. Implement within that approved plan.`]
      : []),
    formatTodoRef(todo?.id),
    `LINKED CHAT: ${chatId}`,
    ...(options.docsContext ? [options.docsContext] : []),
    '',
    'First load the current todo with todo_show, including every body/plan page. The live todo is the source of truth; re-check approval before execution. Never infer approval from status doing or this snapshot.',
    'Siblings run sequentially in sibling order by default (parallel needs an explicit parent run_mode); parent status follows its children, never forced done. Status transitions: idea -> ready -> doing -> done, and a leaf is done only after its acceptance criteria and required verification pass.',
    'Update the todo only through the MCP todo_update contract described by the canonical protocol/source; never reproduce a copied HTTP payload.',
    'If the Cretli MCP tools are unavailable, read that canonical protocol/source from the filesystem and report a concrete blocker instead of guessing or executing a copied plan.',
    ...(options.previousChats?.length
      ? ['Earlier chats are listed by todo_show; read relevant history with chat_show, then chat_history/chat_event as needed.']
      : []),
  ].join('\n');
}

/**
 * Initial prompt for a direct executor or a subtree orchestrator.
 * Todo updates go through MCP tools, so the prompt carries no callback URL.
 *
 * @param {{ id: string, title?: string, status?: string, plan?: { markdown?: string, approvedAt?: string } }} todo
 * @param {string} chatId
 * @param {{ hasChildren?: boolean, underFeedbackRoot?: boolean, previousChats?: Array<Record<string, any>>, reviewerPool?: Record<string, any>[], reviewerPoolStrict?: boolean, reviewerPolicies?: Record<string, any>[], workPolicies?: Record<string, any>[], docsContext?: string }} [options]
 * @returns {string}
 */
export function buildTodoAgentInitialPrompt(todo, chatId, options = {}) {
  const hasChildren = options.hasChildren === true;
  const role = hasChildren
    ? 'You orchestrate the entire subtree of a Cretli Todo. Delegate implementation and review; do not implement in this chat.'
    : 'You are the direct executor of a Cretli Todo. Implement in this chat; do not start child delegations.';
  const protocol = hasChildren
    ? buildTodoExecutionProtocolPointer()
    : `Before working, read and follow the direct-executor protocol at ${resolveProjectPath('docs', 'todo-direct-executor-protocol.md')}.`;
  const pool = Array.isArray(options.reviewerPool) ? options.reviewerPool : [];
  const policies = reviewerPolicyList(options);
  const workPolicies = workPolicyList(options);
  return [role, '', buildTodoStartContext(todo, chatId, options), '', protocol,
    ...(hasChildren && (pool.length > 0 || policies.length > 0 || workPolicies.length > 0)
      ? [buildReviewerPoolInstruction(pool, { strict: options.reviewerPoolStrict === true, policies, workPolicies })]
      : []),
    'If the current plan is approved (on this todo or on an ancestor, see the plan_gate line of todo_show), continue its unfinished work without asking for approval again. Otherwise prepare or update the plan with todo_update and STOP for human approval; never approve it yourself.',
    ...(options.underFeedbackRoot === true ? [FEEDBACK_UNTRUSTED_RULE] : []),
    'Report changes, verification results and remaining blockers.',
  ].join('\n');
}

/** Keep the execution workflow in one source for starts, continuations and MCP. */
function buildTodoExecutionProtocolPointer() {
  return `Before starting a leaf, read ${resolveProjectPath('lib', 'todo-execution-prompt.js')} and follow the TODO EXECUTION WORKFLOW exported as TODO_EXECUTION_WORKFLOW. Continue automatically through unfinished descendants; never bypass a plan approval gate.`;
}

/**
 * Initial prompt for a chat that only reviews and refines the plan of a Todo
 * with the `cretli-todo-refine-loop` skill. It never asks for implementation.
 *
 * @param {{ id: string, title?: string, status?: string, plan?: { markdown?: string } }} todo
 * @param {string} chatId
 * @param {{
 *   previousChats?: Array<{ id?: string, title?: string, roles?: string[] }>,
 *   planReviewerSession?: { id?: string, cooperationMode?: string },
 *   docsContext?: string,
 *   reviewerPool?: Array<{ harness?: string, model?: string }>,
 *   reviewerPoolStrict?: boolean,
 *   reviewerPolicies?: any[],
 *   workPolicies?: any[],
 *   resumeRounds?: boolean,
 * }} [options]
 * @returns {string}
 */
export function buildTodoRefineInitialPrompt(todo, chatId, options = {}) {
  const todoId = todo?.id || '';
  const title = todo?.title != null ? String(todo.title) : '';
  const status = todo?.status != null ? String(todo.status) : 'idea';
  const hasPlan = !!(todo?.plan && typeof todo.plan === 'object' && String(todo.plan.markdown || '').trim());
  const todoRef = formatTodoRef(todoId);
  const mode = String(options.planReviewerSession?.cooperationMode || 'independent').trim() || 'independent';
  const sessionId = String(options.planReviewerSession?.id || '').trim();
  const hasPreviousChats = Array.isArray(options.previousChats) && options.previousChats.length > 0;
  const pool = Array.isArray(options.reviewerPool) ? options.reviewerPool : [];
  const policies = reviewerPolicyList(options);
  const workPolicies = workPolicyList(options);
  return (
    'You are refining the plan of a Cretli Todo. Do not implement it.\n\n' +
    `TODO (id: ${todoId}):\n` +
    `Title: ${title}\n` +
    `Status: ${status}\n` +
    `Plan: ${hasPlan ? 'saved on the todo' : 'none yet; the todo body is the starting point'}\n` +
    (todoRef ? `${todoRef}\n` : '') +
    `LINKED CHAT: ${chatId}\n\n` +
    (options.docsContext ? `${options.docsContext}\n\n` : '') +
    'Run the skill @cretli-todo-refine-loop on this todo as the root; if its text is not included ' +
    'above, read its listed SKILL.md first.\n\n' +
    `Cooperation mode: ${mode}. ` +
    (sessionId
      ? `The server already opened plan-reviewer session ${sessionId} for the current plan revision; pass it as plan_reviewer_session_id. After every plan rewrite call reviewer_session with this mode and use the session id it returns (the revision changed).\n\n`
      : 'After saving the plan and after every rewrite, call reviewer_session with this mode and use the returned session id.\n\n') +
    (options.resumeRounds === true
      ? 'A human asked for one more refine round after the round cap (or repeated findings); the ' +
        'server already lifted that stop (workflow_update resume_rounds). Run exactly one more ' +
        'review round on the current plan, then report.\n\n'
      : '') +
    'Limits: do not start any leaf, do not change the todo status, never set plan approval ' +
    '(only a human approves), do not commit or push. These limits bind this refinement run only: ' +
    'do not copy them into the plan\'s acceptance criteria. The executor that later implements the ' +
    'plan marks the leaf done itself once its criteria and verification pass.\n\n' +
    (hasPreviousChats
      ? 'Earlier chats are listed by todo_show; read one with chat_show (8-char prefix ok; chat_event ' +
        'needs the full id from its output).\n\n'
      : '') +
    ((pool.length > 0 || policies.length > 0 || workPolicies.length > 0)
      ? `${buildReviewerPoolInstruction(pool, { strict: options.reviewerPoolStrict === true, policies, workPolicies })}\n\n`
      : '') +
    'Finish with the final report the skill describes.'
  );
}

/**
 * Initial prompt for the per-todo "do everything" orchestrator (`mode: 'full'`):
 * plan refine -> human approval gate -> implement/review/fix -> integration
 * preparation. The phase preamble is derived from the persisted plan; the
 * shared execution workflow is loaded from its canonical source.
 *
 * @param {{ id: string, title?: string, status?: string, plan?: { markdown?: string, approvedAt?: string }, review?: { plan?: { state?: string } } }} todo
 * @param {string} chatId
 * @param {{ items?: Record<string, any>[], underFeedbackRoot?: boolean, previousChats?: Array<{ id?: string, title?: string, roles?: string[] }>, phases?: Record<string, any>, approvedAncestor?: { id: string, title?: string } | null, reviewerPool?: Record<string, any>[], reviewerPoolStrict?: boolean, reviewerPolicies?: Record<string, any>[], workPolicies?: Record<string, any>[], docsContext?: string }} [options]
 *   `phases` is the effective phase map from `lib/watcher-phases.js`; `approvedAncestor`
 *   is the nearest ancestor with a human-approved plan.
 * @returns {string}
 */
export function buildTodoFullOrchestratorPrompt(todo, chatId, options = {}) {
  const plan = todo?.plan && typeof todo.plan === 'object' ? todo.plan : null;
  const hasPlan = !!(plan && String(plan.markdown || '').trim());
  // Approval on an ancestor opens the gate too (same rule as the tree).
  const isApproved = (hasPlan && !!String(plan.approvedAt || '').trim()) || !!readApprovedAncestor(options);
  const reviewState = String(todo?.review?.plan?.state || '').trim();
  const isReviewPassed = reviewState === 'passed' || reviewState === 'manual';
  const phases = resolveEffectivePhases({ phases: options.phases }, []);
  const track = options.underFeedbackRoot === true ? 'sensitive' : resolveTodoTrack(options.items || [], todo);
  const needsReview = track === 'sensitive';
  let phase;
  if (!isApproved && !phases.plan) {
    phase = [
      'CURRENT PHASE: planning, but the `plan` phase is disabled for this todo.',
      'Do not run plan refinement. Report `phase_disabled:plan` and STOP; only a human approves a plan.',
    ];
  } else if (!isApproved) {
    phase = [
      'CURRENT PHASE: planning / approval gate.',
      phases.review && needsReview && !isReviewPassed
        ? '1. Run the skill @cretli-todo-refine-loop on this todo as the root until plan review passes or a stop rule fires. Use reviewer_session after every plan rewrite.'
        : hasPlan
        ? '1. Keep the saved plan draft; do not start plan reviews.'
        : track === 'quick'
        ? '1. Write a plan draft directly from the todo body with todo_update patch.plan.markdown; do not start plan reviews.'
        : '1. Delegate a planner with requested_role=plan to write a plan draft from the todo body with todo_update patch.plan.markdown; do not start plan reviews.',
      '2. Approval gate: when the plan draft is saved but not yet approved, STOP and report `ready for human approval`. Only a human approves a plan, in the UI. Never approve it yourself and never start a leaf before approval.',
    ];
  } else if (!phases.implement) {
    phase = [
      'CURRENT PHASE: execution, but the `implement` phase is disabled for this todo.',
      'Do not start implement/review/fix delegations. Report `ready: implement phase disabled` (phase_disabled:implement) and STOP.',
    ];
  } else {
    phase = [
      'CURRENT PHASE: execution (the plan of this todo or of an ancestor is approved by a human).',
      '3. Implementation: load and run the TODO EXECUTION WORKFLOW on the whole subtree — implement, review and fix every leaf until all descendants are done.',
      ...(track === 'sensitive' ? [buildTodoTrackReviewInstruction(track, todo.id)] : []),
      phases.integrate
        ? '4. Integration (prepare only): once every leaf is done, call todo_integration with action prepare on this todo (todo_show first for expected_updated_at) so it reaches integration state `awaiting`, then STOP. It only builds the worktree patch. Never apply or merge into the project folder. Confirming integration is a human attestation: never call todo_integration with action confirm. `no_worktree` means the todo ran in the project folder: there is nothing to prepare, report that the changes are in the project folder and STOP. Any other failure (integration_locked, busy, ...) is the blocker to report.'
        : '4. Integration is disabled for this run: once every leaf is done, STOP. Never call todo_integration with action confirm.',
    ];
  }
  return (
    'You are the per-todo orchestrator ("do everything") for a Cretli Todo. You delegate work to child chats and do not implement in this chat.\n\n' +
    `${buildTodoStartContext(todo, chatId, options)}\n\n` +
    `${phase.join('\n')}\n\n` +
    'Limits: never commit, push or merge; never set plan approval; never confirm integration. Resume = the user starts this orchestrator again; the user can stop this run by cancelling this chat, and child runs with delegation_cancel.\n\n' +
    `${buildTodoExecutionProtocolPointer()}\n\n` +
    ((Array.isArray(options.reviewerPool) && options.reviewerPool.length > 0)
      || reviewerPolicyList(options).length > 0
      || workPolicyList(options).length > 0
      ? `${buildReviewerPoolInstruction(options.reviewerPool || [], { strict: options.reviewerPoolStrict === true, policies: reviewerPolicyList(options), workPolicies: workPolicyList(options) })}\n\n`
      : '') +
    'Finish with a final report: phase reached, leaves done/open, blockers.'
  );
}

/** Draft-only start: approval and execution remain separate human actions. */
export function buildTodoPlanDraftPrompt(todo, chatId, options = {}) {
  return [
    'You are writing a plan draft for a Cretli Todo.',
    buildTodoStartContext(todo, chatId, options),
    'Load all body and plan pages with todo_show. Turn the body into a concrete plan with scope, acceptance criteria, verification and risks.',
    'Save only patch.plan.markdown with todo_update using the current expected_updated_at. Keep the todo status unchanged and never set approvedAt.',
    'Do not start reviewers or execution. Finish with ready for human approval and show the todo tree widget so the human can approve in the UI.',
  ].join('\n');
}
