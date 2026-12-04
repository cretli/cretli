/**
 * Builtin MCP tools behind Settings → Delegations: read the workspace's
 * delegation settings (with sources, scopes and a revision token) and apply a
 * narrow, audited compare-and-set patch of the review options.
 *
 * Names stay inside the bridge segment budget (tests/mcp-tool-names.test.js),
 * hence `deleg_` instead of `delegation_settings_`.
 */

import { requireClientMethod } from './client-scope.js';
import { mcpToolResult } from './result.js';

export const DELEGATION_SETTINGS_TOOL_NAMES = Object.freeze({
  get: 'deleg_settings',
  patch: 'deleg_settings_set',
});

/**
 * @param {Record<string, any>} result
 * @returns {Record<string, any>}
 */
function jsonResult(result) {
  return mcpToolResult(JSON.stringify(result, null, 2), result);
}

const SELECTION_SCHEMA = {
  type: 'object',
  properties: {
    selection: {
      type: 'string',
      enum: ['auto', 'fixed_pair'],
      description: 'auto = model_pick chooses independent reviewers; fixed_pair = keep the existing configured/learned pair (refused when no valid pair exists).',
    },
  },
  required: ['selection'],
  additionalProperties: false,
};

export const DELEGATION_SETTINGS_MCP_TOOLS = Object.freeze([
  {
    name: DELEGATION_SETTINGS_TOOL_NAMES.get,
    readOnly: true,
    description: 'Read Settings → Delegations of the calling chat\'s workspace: saved and effective values, the source of each value (workspace | env | default), scopes (workspace writable; env and server-wide fields read-only), the per-subject reviewer policy, and `revision` (pass it as expected_revision to deleg_settings_set). Also returns `ui`: the server-known address of Cretli\'s own UI and whether this workspace allows Browser to open it (`allowSelfOrigin`, granted only by the user in Settings → App → Browser). The workspace comes from the session, never from an argument. Read-only.',
    inputSchema: { type: 'object', properties: {} },
    async handler(_args, { client }) {
      requireClientMethod(client, 'delegationSettings');
      return jsonResult(await client.delegationSettings({ op: 'get' }));
    },
  },
  {
    name: DELEGATION_SETTINGS_TOOL_NAMES.patch,
    readOnly: false,
    description: 'Use ONLY when the user explicitly told you to change these review settings in this chat; never on your own initiative, never to unblock a review by yourself. '
      + 'Changes this workspace\'s Settings → Delegations → Review: `review_fanout` (1 or 2 reviewers; null = back to env/default) and `reviewer_policy.plan|code.selection` (auto | fixed_pair). '
      + 'Nothing else is writable here (code review phase, sandbox, certification, favorites and session stay as they are); env and server-wide settings are read-only. '
      + 'Requires `expected_revision` from deleg_settings: a stale revision returns CONFLICT and writes nothing. Agent mode in a top-level chat only: refused in Plan/Ask, Scout, Watcher cycles and every delegation child (review included). '
      + 'Each change is audited with the calling chat. Author/reviewer independence is still enforced on delegation_start.',
    inputSchema: {
      type: 'object',
      properties: {
        expected_revision: { type: 'string', description: 'revision from the latest deleg_settings read (required).' },
        scope: { type: 'string', enum: ['workspace'], description: 'Only workspace is writable (default).' },
        review_fanout: { type: ['integer', 'null'], enum: [1, 2, null], description: 'Reviewers per review round: 1 or 2; null resets to the env/default value.' },
        reviewer_policy: {
          type: 'object',
          // Subject keys (plan | code) are validated by the server; they are not
          // declared as `properties` so no schema ever carries a `plan` object
          // that could look like a todo plan patch.
          description: 'Per-subject reviewer selection, keys plan and/or code, e.g. { "code": { "selection": "auto" } }. An omitted subject stays unchanged; other keys are refused.',
          additionalProperties: SELECTION_SCHEMA,
        },
      },
      required: ['expected_revision'],
    },
    async handler(args, { client, session }) {
      requireClientMethod(client, 'delegationSettings');
      const mode = typeof session?.getMode === 'function' ? session.getMode() : session?.mode;
      return jsonResult(await client.delegationSettings({ ...(args || {}), op: 'patch', mode: String(mode || '') }));
    },
  },
]);
