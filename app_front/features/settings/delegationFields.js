/** Fields per editable subtab, in render order. `kind` selects the control. */
export const DELEGATION_SUBTAB_FIELDS = Object.freeze({
  limits: [
    { field: 'max_depth', kind: 'int', min: 1, max: 8 },
    { field: 'tree_slot_limit', kind: 'int', min: 0 },
    { field: 'resume_context_cap_rounds', kind: 'int', min: 0 },
    { field: 'run_deadline_implement_ms', kind: 'int', min: 0 },
    { field: 'run_deadline_review_fix_ms', kind: 'int', min: 0 },
    { field: 'cancelling_timeout_ms', kind: 'int', min: 1 },
    { field: 'global_limit', kind: 'int', min: 0 },
    { field: 'queue_max', kind: 'int', min: 0 },
    { field: 'parallel_implement_fanout', kind: 'fanout', options: ['1', '2', '3', '4', '5'] },
    { field: 'auto_verify_handoff', kind: 'bool' },
  ],
  review: [
    { field: 'review_fanout', kind: 'fanout' },
    { field: 'review_allow_uncertified', kind: 'bool' },
    { field: 'codex_review_sandbox', kind: 'bool' },
    { field: 'code_review_phase', kind: 'bool' },
    { field: 'code_review_max_closures', kind: 'int', min: 0 },
    { field: 'reviewer_policy', kind: 'reviewer_policy' },
  ],
  // One owner form for chat continuation per role: plan / implement / fix
  // switches plus the review session scope of `reviewer_policy`. Reviewer
  // membership (auto / fixed pair) stays in the Review subtab.
  sessions: [
    { field: 'continue_plan_sessions', kind: 'continuation_bool' },
    { field: 'plan_session_scope', kind: 'continuation_scope' },
    { field: 'continue_implement_sessions', kind: 'continuation_bool' },
    { field: 'implement_session_scope', kind: 'continuation_scope' },
    { field: 'continue_fix_sessions', kind: 'continuation_bool' },
    { field: 'fix_session_scope', kind: 'continuation_scope' },
    { field: 'continue_cross_role_sessions', kind: 'continuation_bool' },
    { field: 'reviewer_policy', kind: 'review_sessions' },
  ],
  models: [
    { field: 'empty_favorites', kind: 'enum', options: ['deny', 'all'] },
    { field: 'plan_window_enabled', kind: 'bool' },
    { field: 'plan_window_hard_free_percent', kind: 'int', min: 1, max: 20 },
  ],
});
