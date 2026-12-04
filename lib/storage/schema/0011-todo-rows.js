/**
 * Schema v11: row-level todos (docs/todo-scalable-architecture.md sections 3.2-3.6).
 *
 * Replaces the whole-document emulation of v7 for the row repository (v7 tables stay for the offline
 * migration/rollback tools until phase 2b/4 rework them). Handlers: lib/storage/todos-rows.js.
 *
 * - `todo`: one row per item, `(ws, id)` unique. Light, indexed columns are mirrors derived from the item
 *   in the writing transaction; the item itself (every non-heavy field, unknown ones included) lives in
 *   `todo_blob(kind='extra')`, heavy fields in their own blob kinds, so a detail read is lossless.
 *   Node-local readiness facts (`self_blocked`, `own_open`, `subtree_open`, ...) and O(1)-mergeable
 *   aggregates (direct-child status and review counters, subtree open/integration counters) are stored;
 *   branch state (blocked/ready) is computed on read by an O(depth) ancestor walk (section 3.3).
 * - `order_key`: sparse fractional sibling order (section 3.2); the dense `sibling_index` exists on detail reads only.
 * - `archived_at`: archive tier (section 3.6); `active` is the archive predicate used as an index key.
 * - `frozen_by_job`, `staged_job_id`, `pending_move_job`: fenced bulk jobs and staged cross-workspace moves
 *   (section 3.3.2); `todo_published_job` is the tiny visibility table the read predicate consults.
 * - `todo_fts`: contentless FTS5 (rowid = `todo.rid`) over title, preview and body; maintained by the handlers.
 */
const REVIEW_STATES = ['none', 'pending', 'passed', 'failed', 'manual', 'stale', 'unknown'];
const reviewCounters = (prefix) => REVIEW_STATES.map((s) => `  ${prefix}_${s} INTEGER NOT NULL DEFAULT 0,`).join('\n');

export default Object.freeze({
  version: 11,
  name: 'todo-rows',
  sql: `
CREATE TABLE todo (
  rid INTEGER PRIMARY KEY,
  ws TEXT NOT NULL CHECK (length(trim(ws)) > 0),
  id TEXT NOT NULL CHECK (length(trim(id)) > 0),
  parent_id TEXT NOT NULL DEFAULT '',
  order_key TEXT NOT NULL CHECK (length(order_key) > 0),
  status TEXT NOT NULL CHECK (status IN ('idea', 'ready', 'doing', 'done', 'deferred')),
  is_leaf INTEGER NOT NULL DEFAULT 1,
  own_open INTEGER NOT NULL DEFAULT 1,
  kids_open INTEGER NOT NULL DEFAULT 0,
  subtree_open INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT '',
  run_mode TEXT NOT NULL DEFAULT '',
  non_blocking INTEGER NOT NULL DEFAULT 0,
  blocked_reason TEXT NOT NULL DEFAULT '',
  assignee_harness TEXT NOT NULL DEFAULT '',
  assignee_model TEXT NOT NULL DEFAULT '',
  assignee_role TEXT NOT NULL DEFAULT '',
  claimed_by_chat_id TEXT NOT NULL DEFAULT '',
  claim_lease_until TEXT NOT NULL DEFAULT '',
  has_plan INTEGER NOT NULL DEFAULT 0,
  plan_approved_at TEXT NOT NULL DEFAULT '',
  self_blocked INTEGER NOT NULL DEFAULT 0,
  feedback_marker INTEGER NOT NULL DEFAULT 0,
  feedback_origin INTEGER NOT NULL DEFAULT 0,
  awaiting_integration INTEGER NOT NULL DEFAULT 0,
  review_code_state TEXT NOT NULL DEFAULT 'none',
  review_plan_state TEXT NOT NULL DEFAULT 'none',
  review_truncated INTEGER NOT NULL DEFAULT 0,
  review_generation INTEGER NOT NULL DEFAULT 0,
  review_decision_key TEXT NOT NULL DEFAULT '',
${reviewCounters('n_rc')}
${reviewCounters('n_rp')}
  n_review_truncated INTEGER NOT NULL DEFAULT 0,
  integration_state TEXT NOT NULL DEFAULT 'unconfirmed',
  integration_detail TEXT NOT NULL DEFAULT '',
  leaf_required INTEGER NOT NULL DEFAULT 0,
  leaf_proven INTEGER NOT NULL DEFAULT 0,
  leaf_awaiting INTEGER NOT NULL DEFAULT 0,
  leaf_rejected INTEGER NOT NULL DEFAULT 0,
  leaf_conflict INTEGER NOT NULL DEFAULT 0,
  leaf_target TEXT,
  integration_via INTEGER NOT NULL DEFAULT 0,
  kids_leaves INTEGER NOT NULL DEFAULT 0,
  kids_required INTEGER NOT NULL DEFAULT 0,
  kids_proven INTEGER NOT NULL DEFAULT 0,
  kids_awaiting INTEGER NOT NULL DEFAULT 0,
  kids_rejected INTEGER NOT NULL DEFAULT 0,
  kids_conflict INTEGER NOT NULL DEFAULT 0,
  n_idea INTEGER NOT NULL DEFAULT 0,
  n_ready INTEGER NOT NULL DEFAULT 0,
  n_doing INTEGER NOT NULL DEFAULT 0,
  n_done INTEGER NOT NULL DEFAULT 0,
  n_deferred INTEGER NOT NULL DEFAULT 0,
  frozen_by_job TEXT NOT NULL DEFAULT '',
  staged_job_id TEXT,
  pending_move_job TEXT,
  has_leaf_material INTEGER NOT NULL DEFAULT 0,
  base_commit TEXT NOT NULL DEFAULT '',
  last_checkpoint_commit TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT '',
  archived_at TEXT,
  active INTEGER GENERATED ALWAYS AS (archived_at IS NULL) VIRTUAL,
  source_todo_id TEXT NOT NULL DEFAULT '',
  preview TEXT NOT NULL DEFAULT '',
  UNIQUE (ws, id)
) STRICT;

CREATE INDEX todo_by_parent ON todo (ws, staged_job_id, parent_id, active, order_key, id);
CREATE INDEX todo_open_siblings ON todo (ws, staged_job_id, parent_id, order_key, id) WHERE subtree_open = 1;
CREATE INDEX todo_by_status ON todo (ws, staged_job_id, active, status, updated_at DESC, id);
CREATE INDEX todo_by_review_code ON todo (ws, staged_job_id, active, review_code_state, status, updated_at DESC, id);
CREATE INDEX todo_by_review_plan ON todo (ws, staged_job_id, active, review_plan_state, status, updated_at DESC, id);
CREATE INDEX todo_by_archived ON todo (ws, staged_job_id, archived_at, updated_at DESC, id);
CREATE INDEX todo_by_updated ON todo (ws, staged_job_id, active, updated_at DESC, id);
CREATE INDEX todo_by_claim ON todo (ws, claimed_by_chat_id) WHERE claimed_by_chat_id <> '';
CREATE INDEX todo_by_open_status ON todo (ws, staged_job_id, status, parent_id) WHERE status IN ('doing', 'ready');
CREATE INDEX todo_ready_leaves ON todo (ws, staged_job_id, priority, id) WHERE status = 'ready' AND is_leaf = 1;
CREATE INDEX todo_by_integration ON todo (ws, staged_job_id, active, integration_state, updated_at DESC, id);
CREATE INDEX todo_by_source ON todo (ws, source_todo_id) WHERE source_todo_id <> '';
CREATE INDEX todo_by_pending_move ON todo (ws, pending_move_job) WHERE pending_move_job IS NOT NULL;
CREATE INDEX todo_by_staged_job ON todo (staged_job_id) WHERE staged_job_id IS NOT NULL;

CREATE TABLE todo_blob (
  ws TEXT NOT NULL,
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('extra', 'body', 'plan', 'changelog', 'review', 'integration', 'activity', 'execution', 'material')),
  content TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  PRIMARY KEY (ws, id, kind)
) STRICT, WITHOUT ROWID;

CREATE TABLE todo_material_ref (
  ws TEXT NOT NULL,
  id TEXT NOT NULL,
  kind TEXT NOT NULL,
  base_ref TEXT NOT NULL,
  delta_ref TEXT,
  PRIMARY KEY (ws, id, kind)
) STRICT, WITHOUT ROWID;
CREATE INDEX todo_material_by_base ON todo_material_ref (base_ref);

CREATE TABLE todo_chat_link (
  ws TEXT NOT NULL,
  todo_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  role TEXT NOT NULL,
  PRIMARY KEY (ws, todo_id, chat_id, role)
) STRICT, WITHOUT ROWID;
CREATE INDEX todo_chat_link_by_chat ON todo_chat_link (chat_id, ws, todo_id);

CREATE TABLE todo_idempotency (
  ws TEXT NOT NULL,
  key TEXT NOT NULL,
  args_sha256 TEXT NOT NULL,
  todo_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (ws, key)
) STRICT, WITHOUT ROWID;

CREATE TABLE workspace_counts (
  ws TEXT NOT NULL,
  dim TEXT NOT NULL,
  key TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (ws, dim, key)
) STRICT, WITHOUT ROWID;

CREATE TABLE workspace_meta (
  ws TEXT PRIMARY KEY,
  revision INTEGER NOT NULL DEFAULT 0,
  schema_version INTEGER NOT NULL DEFAULT 1,
  park_root_id TEXT NOT NULL DEFAULT '',
  n_roots INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT ''
) STRICT, WITHOUT ROWID;

CREATE TABLE todo_int_target (
  ws TEXT NOT NULL,
  node_id TEXT NOT NULL,
  target TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (ws, node_id, target)
) STRICT, WITHOUT ROWID;

CREATE TABLE todo_bulk_job (
  job_id TEXT PRIMARY KEY,
  ws TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('archive', 'restore', 'reparent', 'move')),
  root_id TEXT NOT NULL,
  target_ws TEXT NOT NULL DEFAULT '',
  target_parent_id TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('running', 'staged', 'published', 'done', 'cancelled')),
  cursor_json TEXT NOT NULL DEFAULT '[]',
  deltas_json TEXT NOT NULL DEFAULT '{}',
  processed INTEGER NOT NULL DEFAULT 0,
  stamp TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT, WITHOUT ROWID;
CREATE INDEX todo_bulk_job_by_state ON todo_bulk_job (state, ws);

CREATE TABLE todo_published_job (
  job_id TEXT PRIMARY KEY
) STRICT, WITHOUT ROWID;

CREATE VIRTUAL TABLE todo_fts USING fts5(
  title, preview, body,
  content = '', contentless_delete = 1, tokenize = 'unicode61 remove_diacritics 2'
);
`,
});
