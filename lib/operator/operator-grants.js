/**
 * Grant table of the internal operator (ADR docs/operator-internal-decision.md,
 * decisions 4, 6, 8 and 9).
 *
 * The internal operator observes and proposes by default. An `act` call is a
 * server-executed change and goes through ONE tool, `operator_act`, whose
 * `action` maps to exactly one grant (G1..G4). The builtin catalog gate decides
 * every call with {@link decideOperatorAct} BEFORE the handler runs:
 *
 * - an action on the never list (or a never field inside its params) is
 *   refused with `FORBIDDEN` (HTTP-style 403) whatever the grants say; no grant
 *   can cover it and the table refuses to load if one tried;
 * - an act action whose grant is off gets the typed denial
 *   `operator_grant_required` naming the grant;
 * - otherwise the call runs.
 *
 * Grants live in the operator store (the SQLite file that also holds
 * `operator_audit`), are off by default, are read fresh on every call (a revoke
 * applies to the very next call) and can only be changed by the owner (Settings,
 * human-only REST) or the external operator (`operator_settings_set`). Every
 * grant/revoke writes an audit row in the same transaction.
 */

import { openOperatorStore, withImmediateTx } from './operator-internal-store.js';

/** Grant ids in the order they are granted (decision 9: one at a time). */
export const OPERATOR_GRANT_IDS = Object.freeze(['G1', 'G2', 'G3', 'G4']);

/** @typedef {'G1' | 'G2' | 'G3' | 'G4'} OperatorGrantId */

/** Human-readable metadata; labels for the UI come from i18n (`settings.operatorGrants.*`). */
export const OPERATOR_GRANTS = Object.freeze({
  G1: Object.freeze({ id: 'G1', key: 'todo_structure', summary: 'Todo structure: accept leaf scopes, reserve/release, defer, start plan review, message an executor via its inbox.' }),
  G2: Object.freeze({ id: 'G2', key: 'local_integration', summary: 'Local integration: start smart-merge / branch-merge integration of a finished subtree, never confirm it.' }),
  G3: Object.freeze({ id: 'G3', key: 'supervised_restart', summary: 'Supervised restart: drain restart through the supervisor; never force, never with protected-path changes.' }),
  G4: Object.freeze({ id: 'G4', key: 'watcher_settings', summary: 'Watcher settings: non-sensitive limits and policy fields, pause/resume, clear a stop, clear backoff.' }),
});

/**
 * Never by the internal operator, regardless of grants (decision 4 + decision-cards.md
 * "Server risk policy" / "Human channel"). The operator may PREPARE the matching
 * human-only card; the owner decides it.
 */
export const OPERATOR_NEVER_ACTIONS = Object.freeze({
  approve_plan: 'plan approval (plan.approvedAt) is human-only',
  confirm_integration: 'confirming an integration (humanAttested) is human-only',
  reject_integration: 'rejecting an integration (humanAttested) is human-only',
  invalidate_integration: 'invalidating integration evidence is human-only',
  integration_no_code: 'attesting "no code changes" is a human integration decision',
  policy_upgrade: 'policy_upgrade cards are human-only',
  push: 'pushing is human-only',
  merge_protected_branch: 'merging to a protected or main branch is human-only',
  data_delete: 'operations on real data are human-only',
  data_migrate: 'migrations of the live data/ store are human-only',
  backup_restore: 'backup restore is human-only',
  secrets: 'secrets and credentials are human-only',
  credentials: 'secrets and credentials are human-only',
  watcher_mode: 'the Watcher mode is human-only',
  watcher_enable: 'enabling or disabling the Watcher is human-only',
  watcher_sensitive_policy: 'sensitive Watcher policy fields are human-only',
  set_grants: 'the operator never changes its own grants',
  set_prompt: 'the operator never changes its own prompt',
  kill_switch: 'the operator never changes its own kill switch',
  force_restart: 'a forced restart is never used by the operator',
});

/**
 * Tools whose effect is on the never list. No act action may map to one; a direct
 * call from an operator run is refused with FORBIDDEN (not just "not allowlisted").
 * External operator tool names (the act adapters reuse them) and builtin names.
 */
export const OPERATOR_NEVER_TOOLS = Object.freeze({
  operator_plan_approve: 'approve_plan',
  operator_todo_integrated: 'confirm_integration',
  operator_watcher_mode: 'watcher_mode',
  operator_settings_set: 'set_grants',
  operator_prompt_change_propose: 'set_prompt',
});

/**
 * Watcher fields G4 can never touch (field-by-field, 403). The ADR list plus every
 * field the external operator already marks sensitive, and the mode/enable/stop
 * switches which have their own human path.
 */
export const OPERATOR_NEVER_WATCHER_FIELDS = Object.freeze([
  'requirePlanApproval', 'planApprovalScope', 'requireReviewForDone', 'requireIndependentReview',
  'autoIntegrate', 'autoRestart', 'worktree', 'worktree.prepareCommand', 'worktree.dirtyPolicy',
  'worktreeCleanup', 'integration', 'scoutAutoCreate', 'scoutTestProbe', 'scoutTestCommand',
  'autoReadyDeadContainerChild', 'mode', 'enabled', 'stopReason', 'stop_reason',
]);

/**
 * Act actions. `tool` is the external operator tool that implements the effect
 * (reused with an internal client identity and the same per-workspace lease);
 * `params` are the only argument names the operator may pass; `fixed` values
 * override whatever the operator sent.
 *
 * @typedef {{ grant: OperatorGrantId, tool: string, params: readonly string[], fixed?: Record<string, unknown>, required?: readonly string[] }} OperatorActSpec
 */
const ACT_TABLE = {
  // G1 todo structure
  todo_reserve: { grant: 'G1', tool: 'operator_todo_reserve', params: ['todo_id', 'hours', 'reason'], required: ['todo_id'] },
  todo_release: { grant: 'G1', tool: 'operator_todo_release', params: ['todo_id', 'reason'], required: ['todo_id'] },
  todo_defer: { grant: 'G1', tool: 'internal:todo_defer', params: ['todo_id', 'expected_updated_at', 'until', 'reason'], required: ['todo_id', 'expected_updated_at', 'reason'] },
  scope_accept: { grant: 'G1', tool: 'operator_scope_accept', params: ['todo_id', 'files', 'expected_updated_at'], required: ['todo_id'] },
  plan_review_start: { grant: 'G1', tool: 'operator_plan_review_start', params: ['todo_id', 'harness', 'model', 'cooperation_mode', 'idempotency_key'], required: ['todo_id', 'harness', 'idempotency_key'] },
  executor_message: { grant: 'G1', tool: 'operator_chat_send', params: ['chat', 'text', 'idempotency_key'], fixed: { deliver: 'queue' }, required: ['chat', 'text', 'idempotency_key'] },
  // G2 local integration (start only; confirmation is a human integration card)
  integrate_tree: { grant: 'G2', tool: 'operator_integrate_tree', params: ['todo_id', 'harness', 'model', 'idempotency_key'], required: ['todo_id', 'harness', 'idempotency_key'] },
  // G3 supervised restart (drain only)
  restart_request: { grant: 'G3', tool: 'operator_restart', params: ['reason', 'mode'], fixed: { mode: 'drain', confirm: true }, required: ['reason'] },
  // G4 Watcher settings (non-sensitive)
  watcher_limits: { grant: 'G4', tool: 'operator_watcher_limits', params: ['limits', 'reason'], fixed: { confirm: true }, required: ['limits'] },
  watcher_policy: { grant: 'G4', tool: 'operator_watcher_policy', params: ['patch', 'reason'], fixed: { confirm: true }, required: ['patch'] },
  watcher_pause: { grant: 'G4', tool: 'operator_watcher_pause', params: ['paused', 'reason'], fixed: { confirm: true }, required: ['paused'] },
  watcher_clear_stop: { grant: 'G4', tool: 'operator_watcher_clear_stop', params: ['reason'], fixed: { confirm: true } },
  watcher_reset_backoff: { grant: 'G4', tool: 'operator_watcher_reset', params: ['todo_ids', 'all_blocked', 'reason'], fixed: { confirm: true } },
};

/**
 * Validates a grant table: every action maps to exactly one known grant, no action
 * is (or maps to a tool) on the never list, params are plain names. Throws on the
 * first violation, so a table that would let a grant cover a never action cannot load.
 *
 * @param {Record<string, any>} table
 * @returns {Readonly<Record<string, OperatorActSpec>>}
 */
export function defineOperatorActTable(table) {
  if (!table || typeof table !== 'object' || Array.isArray(table)) throw invalidTable('table must be an object');
  /** @type {Record<string, OperatorActSpec>} */
  const out = {};
  for (const [action, spec] of Object.entries(table)) {
    if (Object.hasOwn(OPERATOR_NEVER_ACTIONS, action)) throw invalidTable(`action ${action} is on the never list`);
    if (!spec || typeof spec !== 'object') throw invalidTable(`action ${action} has no spec`);
    if (!OPERATOR_GRANT_IDS.includes(spec.grant)) throw invalidTable(`action ${action} maps to unknown grant ${String(spec.grant)}`);
    if (typeof spec.tool !== 'string' || !spec.tool) throw invalidTable(`action ${action} has no tool`);
    if (Object.hasOwn(OPERATOR_NEVER_TOOLS, spec.tool)) throw invalidTable(`action ${action} maps to never-list tool ${spec.tool}`);
    if (!Array.isArray(spec.params) || spec.params.some((name) => typeof name !== 'string' || !name)) throw invalidTable(`action ${action} params must be names`);
    out[action] = Object.freeze({
      grant: spec.grant,
      tool: spec.tool,
      params: Object.freeze([...spec.params]),
      ...(spec.fixed ? { fixed: Object.freeze({ ...spec.fixed }) } : {}),
      required: Object.freeze([...(spec.required || [])]),
    });
  }
  return Object.freeze(out);
}

function invalidTable(message) {
  return Object.assign(new Error(`Invalid operator grant table: ${message}`), { code: 'OPERATOR_GRANT_TABLE_INVALID' });
}

export const OPERATOR_ACT_ACTIONS = defineOperatorActTable(ACT_TABLE);

/**
 * @typedef {{ id: OperatorGrantId, key: string, granted: boolean, grantedAt: string | null, grantedBy: string | null,
 *   revokedAt: string | null, revokedBy: string | null, lastUsedAt: string | null }} OperatorGrantState
 * @typedef {{ outcome: 'allowed' | 'denied' | 'forbidden', action: string, grant: string, reason: string, field?: string, message: string }} OperatorActDecision
 */

/** @param {Record<string, any>} patch @param {string} prefix @returns {string[]} dotted keys */
function dottedKeys(patch, prefix = '') {
  const keys = [];
  for (const [key, value] of Object.entries(patch || {})) {
    const name = prefix ? `${prefix}.${key}` : key;
    keys.push(name);
    if (!prefix && value && typeof value === 'object' && !Array.isArray(value) && key === 'worktree') keys.push(...dottedKeys(value, name));
  }
  return keys;
}

/**
 * Never-list checks that depend on params (decided before the grant check).
 *
 * @param {string} action
 * @param {Record<string, any>} params
 * @returns {{ reason: string, field?: string } | null}
 */
function neverInParams(action, params) {
  if (action === 'watcher_policy' && params.patch && typeof params.patch === 'object' && !Array.isArray(params.patch)) {
    const field = dottedKeys(params.patch).find((key) => OPERATOR_NEVER_WATCHER_FIELDS.includes(key));
    if (field) return { reason: 'operator_never_field', field };
  }
  if (action === 'watcher_limits' && params.limits && typeof params.limits === 'object' && !Array.isArray(params.limits)) {
    const field = Object.keys(params.limits).find((key) => OPERATOR_NEVER_WATCHER_FIELDS.includes(key));
    if (field) return { reason: 'operator_never_field', field };
  }
  if (action === 'restart_request' && params.mode !== undefined && params.mode !== 'drain') {
    return { reason: 'operator_never', field: 'mode' };
  }
  return null;
}

/**
 * Pure gate decision for one `operator_act` call.
 *
 * @param {{ action?: unknown, params?: unknown }} input
 * @param {Partial<Record<string, { granted?: boolean }>> | null | undefined} grants current grant state (read fresh per call)
 * @returns {OperatorActDecision}
 */
export function decideOperatorAct(input, grants) {
  const action = String(input?.action ?? '').trim();
  const params = input?.params && typeof input.params === 'object' && !Array.isArray(input.params) ? /** @type {Record<string, any>} */ (input.params) : {};
  if (Object.hasOwn(OPERATOR_NEVER_ACTIONS, action)) {
    return { outcome: 'forbidden', action, grant: '', reason: 'operator_never', message: `Forbidden for the operator regardless of grants: ${OPERATOR_NEVER_ACTIONS[action]}. Prepare the human-only card instead.` };
  }
  const spec = Object.hasOwn(OPERATOR_ACT_ACTIONS, action) ? OPERATOR_ACT_ACTIONS[action] : null;
  if (!spec) {
    return { outcome: 'denied', action, grant: '', reason: 'operator_act_unknown', message: `Unknown operator act action "${action}". Allowed: ${Object.keys(OPERATOR_ACT_ACTIONS).join(', ')}.` };
  }
  const never = neverInParams(action, params);
  if (never) {
    return { outcome: 'forbidden', action, grant: spec.grant, reason: never.reason, field: never.field, message: `Forbidden for the operator regardless of grants: ${action} cannot change ${never.field}.` };
  }
  const unknownParam = Object.keys(params).find((key) => !spec.params.includes(key));
  if (unknownParam) {
    return { outcome: 'denied', action, grant: spec.grant, reason: 'operator_act_invalid_params', field: unknownParam, message: `Parameter "${unknownParam}" is not accepted by ${action} (allowed: ${spec.params.join(', ')}).` };
  }
  const missing = spec.required.find((key) => params[key] === undefined || params[key] === null || params[key] === '');
  if (missing) {
    return { outcome: 'denied', action, grant: spec.grant, reason: 'operator_act_invalid_params', field: missing, message: `Parameter "${missing}" is required for ${action}.` };
  }
  if (grants?.[spec.grant]?.granted !== true) {
    return { outcome: 'denied', action, grant: spec.grant, reason: 'operator_grant_required', message: `Action ${action} needs grant ${spec.grant} (${OPERATOR_GRANTS[spec.grant].key}), which the owner has not granted. Propose it instead.` };
  }
  return { outcome: 'allowed', action, grant: spec.grant, reason: 'granted', message: '' };
}

/**
 * Never-list classification of a direct builtin call from an operator run (not
 * `operator_act`). Returns the never action, or '' when the call is not on the list
 * (the allowlist then decides as before).
 *
 * @param {string} tool canonical builtin tool name
 * @param {Record<string, any>} args
 * @returns {string}
 */
export function classifyOperatorNeverBuiltinCall(tool, args = {}) {
  const name = String(tool || '').trim().toLowerCase();
  if (Object.hasOwn(OPERATOR_NEVER_TOOLS, name)) return OPERATOR_NEVER_TOOLS[name];
  const a = args && typeof args === 'object' ? args : {};
  if (name === 'todo_integration') {
    const action = String(a.action || '').trim().toLowerCase();
    if (action === 'confirm') return 'confirm_integration';
    if (action === 'reject') return 'reject_integration';
    if (action === 'invalidate') return 'invalidate_integration';
    if (action === 'no_code') return 'integration_no_code';
  }
  if (name === 'todo_update' && a.patch && typeof a.patch === 'object' && a.patch.plan && typeof a.patch.plan === 'object'
    && Object.hasOwn(a.patch.plan, 'approvedAt')) return 'approve_plan';
  if ((name === 'watcher_set' || name === 'watcher_update') && (a.mode !== undefined || a.enabled !== undefined)) return 'watcher_mode';
  if ((name === 'watcher_set' || name === 'watcher_update') && a.policy && typeof a.policy === 'object'
    && dottedKeys(a.policy).some((key) => OPERATOR_NEVER_WATCHER_FIELDS.includes(key))) return 'watcher_sensitive_policy';
  return '';
}

// ---- Store ----------------------------------------------------------------

/** Principals allowed to change grants. The internal operator is deliberately absent. */
export const OPERATOR_GRANT_PRINCIPALS = Object.freeze(['owner', 'external_operator']);

const iso = (ms) => new Date(ms).toISOString();

/** @returns {Record<OperatorGrantId, OperatorGrantState>} all off */
function emptyGrants() {
  return /** @type {any} */ (Object.fromEntries(OPERATOR_GRANT_IDS.map((id) => [id, {
    id, key: OPERATOR_GRANTS[id].key, granted: false, grantedAt: null, grantedBy: null, revokedAt: null, revokedBy: null, lastUsedAt: null,
  }])));
}

/**
 * Grant state, read fresh from the store. Rows with unknown grant ids are never
 * honoured (they are reported in `rejected`).
 *
 * @param {Record<string, any>} [options] `{ dataDir?, file? }`
 * @returns {{ grants: Record<OperatorGrantId, OperatorGrantState>, rejected: string[] }}
 */
export function readOperatorGrants(options = {}) {
  const grants = emptyGrants();
  const rejected = [];
  const db = openOperatorStore(options);
  try {
    for (const row of db.prepare('SELECT * FROM operator_grants').all()) {
      const id = String(row.grant_id);
      if (!OPERATOR_GRANT_IDS.includes(id)) { rejected.push(id); continue; }
      grants[/** @type {OperatorGrantId} */ (id)] = {
        id: /** @type {OperatorGrantId} */ (id),
        key: OPERATOR_GRANTS[id].key,
        granted: Number(row.granted) === 1,
        grantedAt: row.granted_at ? String(row.granted_at) : null,
        grantedBy: row.granted_by ? String(row.granted_by) : null,
        revokedAt: row.revoked_at ? String(row.revoked_at) : null,
        revokedBy: row.revoked_by ? String(row.revoked_by) : null,
        lastUsedAt: row.last_used_at ? String(row.last_used_at) : null,
      };
    }
  } finally {
    db.close();
  }
  return { grants, rejected };
}

function grantError(code, message, status) {
  return Object.assign(new Error(message), { code, status });
}

/**
 * Grant or revoke one grant. Only the owner or the external operator may call it;
 * the internal operator (or any other principal) gets a 403. The change and its
 * audit row are one transaction.
 *
 * @param {{ grantId: unknown, granted: unknown, principal: unknown, actor?: unknown, reason?: unknown }} input
 * @param {Record<string, any>} [options] `{ dataDir?, file?, now? }`
 * @returns {OperatorGrantState}
 */
export function setOperatorGrant(input, options = {}) {
  const principal = String(input?.principal || '');
  if (!OPERATOR_GRANT_PRINCIPALS.includes(principal)) {
    throw grantError('operator_grant_self_change', 'Grants can only be changed by the owner (Settings) or the external operator; the internal operator never changes its own grants.', 403);
  }
  const grantId = String(input?.grantId || '').trim().toUpperCase();
  if (!OPERATOR_GRANT_IDS.includes(grantId)) throw grantError('VALIDATION_ERROR', `Unknown grant id "${String(input?.grantId)}" (allowed: ${OPERATOR_GRANT_IDS.join(', ')})`, 400);
  if (typeof input?.granted !== 'boolean') throw grantError('VALIDATION_ERROR', 'granted must be a boolean', 400);
  const granted = input.granted;
  const actor = String(input?.actor || principal).slice(0, 120);
  const reason = String(input?.reason || '').slice(0, 500);
  const at = iso(options.now ?? Date.now());
  const db = openOperatorStore(options);
  try {
    withImmediateTx(db, () => {
      const existing = db.prepare('SELECT * FROM operator_grants WHERE grant_id = ?').get(grantId);
      if (!existing) {
        db.prepare('INSERT INTO operator_grants(grant_id, granted, granted_at, granted_by, revoked_at, revoked_by, last_used_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)')
          .run(grantId, granted ? 1 : 0, granted ? at : null, granted ? `${principal}:${actor}` : null, granted ? null : at, granted ? null : `${principal}:${actor}`, at);
      } else if (granted) {
        db.prepare('UPDATE operator_grants SET granted = 1, granted_at = ?, granted_by = ?, updated_at = ? WHERE grant_id = ?').run(at, `${principal}:${actor}`, at, grantId);
      } else {
        db.prepare('UPDATE operator_grants SET granted = 0, revoked_at = ?, revoked_by = ?, updated_at = ? WHERE grant_id = ?').run(at, `${principal}:${actor}`, at, grantId);
      }
      db.prepare('INSERT INTO operator_audit(run_id, tool, action, outcome, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run('', 'operator_grants', granted ? 'grant' : 'revoke', 'allowed', JSON.stringify({ grant: grantId, principal, actor, reason }), at);
    });
  } finally {
    db.close();
  }
  return readOperatorGrants(options).grants[/** @type {OperatorGrantId} */ (grantId)];
}

/**
 * Records that a grant was exercised (allowed act call).
 *
 * @param {string} grantId
 * @param {Record<string, any>} [options]
 */
export function markOperatorGrantUsed(grantId, options = {}) {
  if (!OPERATOR_GRANT_IDS.includes(grantId)) return;
  const db = openOperatorStore(options);
  try {
    db.prepare('UPDATE operator_grants SET last_used_at = ? WHERE grant_id = ?').run(iso(options.now ?? Date.now()), grantId);
  } finally {
    db.close();
  }
}

/**
 * Recent audit rows that concern grants: act decisions/results and grant changes.
 *
 * @param {{ grantId?: string, limit?: number }} [filter]
 * @param {Record<string, any>} [options]
 * @returns {Array<{ id: number, runId: string, tool: string, action: string, outcome: string, detail: Record<string, any>, createdAt: string }>}
 */
export function listOperatorGrantAudit(filter = {}, options = {}) {
  const limit = Math.min(500, Math.max(1, Math.floor(Number(filter.limit) || 50)));
  const db = openOperatorStore(options);
  try {
    const rows = db.prepare("SELECT * FROM operator_audit WHERE tool IN ('operator_act', 'operator_grants') ORDER BY id DESC LIMIT ?").all(limit * 4);
    const out = [];
    for (const row of rows) {
      let detail = {};
      try { detail = JSON.parse(String(row.detail || '{}')); } catch { detail = {}; }
      if (filter.grantId && detail.grant !== filter.grantId) continue;
      out.push({ id: Number(row.id), runId: String(row.run_id || ''), tool: String(row.tool), action: String(row.action || ''), outcome: String(row.outcome), detail, createdAt: String(row.created_at) });
      if (out.length >= limit) break;
    }
    return out;
  } finally {
    db.close();
  }
}

// ---- G3 protected paths (decision 6) ---------------------------------------

/**
 * Paths whose change never restarts automatically: the grant table, the operator
 * tool gate, the decision-resolution route and human-only checks, auth, the
 * supervisor and the operator's own run/queue code. A restart request whose delta
 * touches one is refused with `operator_restart_protected_path` and becomes an
 * owner decision. Entries ending in `/` match a directory prefix.
 */
export const OPERATOR_PROTECTED_PATHS = Object.freeze([
  'lib/operator/',
  'lib/mcp/builtin/catalog.js',
  'lib/mcp/builtin/operator-run-tools.js',
  'lib/mcp/mcp-external-operator-tools.js',
  'lib/mcp/operator-settings-sections.js',
  'lib/routes/operator-internal-routes.js',
  'lib/routes/decisions-routes.js',
  'lib/decisions/',
  'lib/auth.js',
  'lib/local-login.js',
  'lib/cretli-supervisor.js',
  'lib/server-restart-policy.js',
  'lib/routes/dev-actions-routes.js',
  'lib/persist/operator-journal-persist.js',
  'server.js',
]);

/**
 * Pure check: which of the changed files are protected.
 *
 * @param {unknown} files repo-relative paths (posix or windows separators)
 * @param {readonly string[]} [protectedPaths]
 * @returns {{ protected: boolean, touched: string[] }}
 */
export function findProtectedPathTouches(files, protectedPaths = OPERATOR_PROTECTED_PATHS) {
  const list = Array.isArray(files) ? files : [];
  const touched = [];
  for (const raw of list) {
    const file = String(raw ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!file) continue;
    if (protectedPaths.some((entry) => (entry.endsWith('/') ? file.startsWith(entry) : file === entry))) touched.push(file);
  }
  return { protected: touched.length > 0, touched: [...new Set(touched)] };
}
