/**
 * Builtin tools for durable timed and conditional wake-up actions.
 */

import { requireClientMethod } from './client-scope.js';
import { resolveCretliToolContext } from './tool-context.js';
import { mcpToolResult } from './result.js';
import { CretliMcpToolError, MCP_BUILTIN_ERROR_CODES } from './errors.js';
import { resolveTodoIdOrPrefix, todoIdResolutionError } from './todo-tools.js';

function render(result, label) {
  if (result?.ok === false) {
    const code = result.status === 404 ? MCP_BUILTIN_ERROR_CODES.NOT_FOUND
      : result.status === 409 ? MCP_BUILTIN_ERROR_CODES.CONFLICT
        : MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR;
    throw new CretliMcpToolError(code, `${label}: ${result.code || 'failed'} (${result.error || ''})`, { reason: String(result.code || '') });
  }
  return mcpToolResult(JSON.stringify(result, null, 2), result);
}

export const CHECK_MCP_TOOLS = Object.freeze([
  {
    name: 'check_schedule',
    readOnly: false,
    description: 'Schedule a durable wake-up at an ISO time with offset (e.g. 2026-12-05T09:00:00+01:00), on a predicate, or both. Actions: start_todo_chat (default, needs todo_id), resume_chat (chat_id defaults to calling chat), notify (no model). At-only grace_ms defaults to 24h (1min..7days); predicates expire after expires_in_ms (default 14 days, counted from at if present). Chat actions execute at most once; uncertain crash recovery blocks instead of replaying. Predicate delegations_finished_since params: { transport, assignment?, sinceMs, minCount (1..1000) }. This tool never calls a model.',
    inputSchema: {
      type: 'object',
      properties: {
        at: { type: 'string', description: 'ISO 8601 timestamp with Z or offset, within 90 days.' },
        grace_ms: { type: 'number', description: 'At-only late delivery window, 60000..604800000 ms; default 24h.' },
        action: { type: 'string', enum: ['start_todo_chat', 'resume_chat', 'notify'] },
        chat_id: { type: 'string', description: 'Chat to resume; defaults to the calling chat.' },
        todo_id: { type: 'string', description: 'Full todo id or unique prefix (at least 8 characters) the fresh chat will work on.' },
        title: { type: 'string', description: 'Short label shown in the scheduler list (max 120 characters).' },
        predicate: {
          type: 'object',
          description: 'Named predicate: { id, params }. Closed registry; unknown ids are refused.',
          properties: { id: { type: 'string' }, params: { type: 'object' } },
          required: ['id'],
        },
        brief: { type: 'string', description: 'Short self-contained instruction for the fresh chat (max 1500 characters).' },
        expires_in_ms: { type: 'number', description: 'Lifetime in ms (60000..90 days; default 14 days).' },
      },
    },
    async handler(args, { client, session }) {
      requireClientMethod(client, 'scheduleCheck');
      const ctx = resolveCretliToolContext(session);
      let todoId;
      if (!args?.action || args.action === 'start_todo_chat') {
        const resolution = await resolveTodoIdOrPrefix(client, ctx, args?.todo_id);
        if (!resolution.ok) throw todoIdResolutionError(args?.todo_id, /** @type {any} */ (resolution));
        todoId = String(resolution.item.id);
      }
      const result = await client.scheduleCheck({
        workspaceFolder: ctx.workspaceFolder,
        todoId,
        at: args?.at,
        graceMs: args?.grace_ms,
        action: { type: args?.action || 'start_todo_chat', chatId: args?.chat_id || ctx.chatId },
        createdByChatId: ctx.chatId,
        title: args?.title,
        predicate: args?.predicate,
        brief: args?.brief,
        expiresInMs: args?.expires_in_ms,
      });
      return render(result, 'check_schedule');
    },
  },
  {
    name: 'check_list',
    readOnly: true,
    description: 'List scheduled checks with state, expiry, started chat and the last in-memory evaluation progress (empty after a server restart until the next tick). Local read only: it never calls a model.',
    inputSchema: { type: 'object', properties: { state: { type: 'string', description: 'Optional state filter: armed, resuming, resumed, cancelled, expired, blocked.' } } },
    async handler(args, { client, session }) {
      requireClientMethod(client, 'listChecks');
      const items = await client.listChecks({ state: args?.state, workspaceFolder: resolveCretliToolContext(session).workspaceFolder });
      return mcpToolResult(JSON.stringify({ items }, null, 2), { items });
    },
  },
  {
    name: 'check_cancel',
    readOnly: false,
    description: 'Cancel one armed scheduled check by id. A cancelled check never starts a chat. This tool never calls a model.',
    inputSchema: { type: 'object', properties: { check_id: { type: 'string', description: 'Scheduled check id from check_list.' } }, required: ['check_id'] },
    async handler(args, { client, session }) {
      requireClientMethod(client, 'cancelCheck');
      const result = await client.cancelCheck({ checkId: String(args?.check_id || '').trim(), workspaceFolder: resolveCretliToolContext(session).workspaceFolder });
      return render(result, 'check_cancel');
    },
  },
]);
