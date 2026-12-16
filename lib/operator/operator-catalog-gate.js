/**
 * Catalog gate for operator run chats (stage 2b). Runs as the FIRST branch of
 * the builtin tool gate, before the Plan-mode open tools, the read-only
 * shortcut and the Scout branch, and writes exactly one `operator_audit` row
 * per decision. An audit write that throws denies the call (fail-closed). A
 * chat whose identity cannot be confirmed (`unknown`) is denied outright.
 */

import { CretliMcpToolError, MCP_BUILTIN_ERROR_CODES } from '../mcp/builtin/errors.js';
import { wrapUntrusted, OPERATOR_UNTRUSTED_TOOL_NAMES, OPERATOR_TOOL_RESULT_MAX_CHARS } from './operator-briefing.js';
import { OPERATOR_ACT_TOOL_NAME, OPERATOR_DENIED_MESSAGE, resolveOperatorBuiltinToolDecision } from './operator-tool-policy.js';
import { OPERATOR_NEVER_ACTIONS, classifyOperatorNeverBuiltinCall, decideOperatorAct } from './operator-grants.js';

/** Typed denial of an act call whose grant is off. */
export const OPERATOR_GRANT_REQUIRED = 'operator_grant_required';

const denied = (message, reason) => new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.PLAN_MODE_DENIED, message, { reason });
/** Never-list refusal: 403 whatever the grants say. */
const forbidden = (message, never, extra = {}) => new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.FORBIDDEN, message, { reason: 'operator_never', never, status: 403, ...extra });

/**
 * Gate of `operator_act`: never list first (403), then the grant held right now
 * (read fresh from the store), with one audit row per decision. Fail-closed: an
 * unreadable grant table or a failed audit write denies the call.
 *
 * @param {unknown} args
 * @param {Record<string, any>} client
 * @returns {Promise<CretliMcpToolError | null>}
 */
async function resolveOperatorActGate(args, client) {
  const input = args && typeof args === 'object' ? /** @type {Record<string, any>} */ (args) : {};
  let grants = null;
  let grantsError = false;
  try {
    if (typeof client.readOperatorGrants !== 'function') throw new Error('grant reader missing');
    grants = await client.readOperatorGrants();
  } catch {
    grantsError = true;
  }
  const decision = decideOperatorAct({ action: input.action, params: input.params }, grantsError ? {} : grants);
  const outcome = grantsError && decision.outcome === 'allowed' ? 'denied' : decision.outcome;
  const reason = grantsError && decision.outcome === 'allowed' ? 'operator_grants_unavailable' : decision.reason;
  try {
    if (typeof client.recordOperatorAudit !== 'function') throw new Error('operator audit writer missing');
    await client.recordOperatorAudit({
      tool: OPERATOR_ACT_TOOL_NAME,
      action: decision.action,
      outcome,
      reason: decision.field ? `${reason}:${decision.field}` : reason,
      args: input.params,
      grant: decision.grant,
      principal: 'internal_operator',
    });
  } catch {
    return denied('Operator audit is unavailable; the call was refused.', 'operator_audit_failed');
  }
  if (outcome === 'forbidden') return forbidden(decision.message, decision.action, { grant: decision.grant, field: decision.field || '' });
  if (outcome === 'denied') {
    const code = reason === 'operator_grant_required' ? OPERATOR_GRANT_REQUIRED : MCP_BUILTIN_ERROR_CODES.PLAN_MODE_DENIED;
    const message = reason === 'operator_grants_unavailable' ? 'Operator grants are unavailable; the call was refused.' : decision.message;
    return new CretliMcpToolError(code, message, { reason, grant: decision.grant, ...(decision.field ? { field: decision.field } : {}) });
  }
  try { await client.markOperatorGrantUsed?.(decision.grant); } catch { /* last-used time is informational */ }
  return null;
}

/**
 * @param {{ name?: string }} tool
 * @param {unknown} args
 * @param {Record<string, any> | null | undefined} client in-process client (host identity + audit writer)
 * @returns {Promise<CretliMcpToolError | null | undefined>} `undefined` = confirmed normal chat (caller continues
 *   with the regular gate); `null` = allowed; an error = denied
 */
export async function resolveOperatorRunGate(tool, args, client) {
  if (!client) return undefined;
  /** @type {'operator' | 'normal' | 'unknown'} */
  let identity;
  try {
    if (typeof client.getOperatorIdentity === 'function') identity = await client.getOperatorIdentity();
    else if (typeof client.isOperatorRunChat === 'function') identity = (await client.isOperatorRunChat()) === true ? 'operator' : 'normal';
    else return undefined;
  } catch {
    identity = 'unknown';
  }
  if (identity === 'normal') return undefined;
  const base = resolveOperatorBuiltinToolDecision(tool?.name, args);
  if (identity === 'operator' && base.tool === OPERATOR_ACT_TOOL_NAME) return resolveOperatorActGate(args, client);
  if (identity === 'operator') {
    // Never-list calls are refused as FORBIDDEN (403), not merely "not allowlisted".
    const never = classifyOperatorNeverBuiltinCall(base.tool, args && typeof args === 'object' ? /** @type {any} */ (args) : {});
    if (never) {
      try {
        if (typeof client.recordOperatorAudit !== 'function') throw new Error('operator audit writer missing');
        await client.recordOperatorAudit({ tool: base.tool, action: base.action, outcome: 'forbidden', reason: `operator_never:${never}`, args, principal: 'internal_operator' });
      } catch { /* the call is refused either way */ }
      return forbidden(`Forbidden for the operator regardless of grants: ${OPERATOR_NEVER_ACTIONS[never] || never}.`, never);
    }
  }
  const decision = identity === 'operator'
    ? base
    : { ...base, allow: false, reason: 'identity_unknown' };
  try {
    if (typeof client.recordOperatorAudit !== 'function') throw new Error('operator audit writer missing');
    await client.recordOperatorAudit({
      tool: decision.tool,
      action: decision.action,
      outcome: decision.allow ? 'allowed' : 'denied',
      reason: decision.reason,
      args,
    });
  } catch {
    return denied('Operator audit is unavailable; the call was refused.', 'operator_audit_failed');
  }
  return decision.allow ? null : denied(OPERATOR_DENIED_MESSAGE, `operator_${decision.reason}`);
}

/**
 * Result path of an allowed builtin call. For an operator run chat the results
 * of tools that carry text written by other agents or users (chat history and
 * search, todos, notes, lessons, findings) are wrapped in the untrusted
 * envelope: escaped, control characters removed, capped. Any other caller, or
 * a tool outside the list, gets the result unchanged. The structured copy of a
 * wrapped result is dropped so the raw text cannot be read around the envelope.
 *
 * @param {{ name?: string }} tool
 * @param {any} result MCP tool result (`{ content: [{ type: 'text', text }], structuredContent? }`)
 * @param {Record<string, any> | null | undefined} client
 * @returns {Promise<any>}
 */
export async function wrapOperatorBuiltinResult(tool, result, client) {
  if (!client || !OPERATOR_UNTRUSTED_TOOL_NAMES.includes(String(tool?.name || '')) || !result || result.isError) return result;
  let operator = false;
  try {
    operator = typeof client.getOperatorIdentity === 'function'
      ? (await client.getOperatorIdentity()) === 'operator'
      : (await client.isOperatorRunChat?.()) === true;
  } catch { operator = false; }
  if (!operator) return result;
  const content = (Array.isArray(result.content) ? result.content : []).map((part) => (part && part.type === 'text'
    ? { ...part, text: wrapUntrusted({ source: `tool:${tool.name}`, text: part.text, maxChars: OPERATOR_TOOL_RESULT_MAX_CHARS }) }
    : { type: 'text', text: wrapUntrusted({ source: `tool:${tool.name}`, text: `[${part?.type || 'non-text'} content omitted]`, maxChars: 100 }) }));
  const { structuredContent, ...rest } = result;
  void structuredContent;
  return { ...rest, content };
}
