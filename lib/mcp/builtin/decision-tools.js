import { resolveCretliToolContext } from './tool-context.js';
import { mcpToolResult } from './result.js';
import { requireClientMethod } from './client-scope.js';
import { DECISION_WAIT_MAX_MS } from '../../decisions/decision-request.js';
import { DECISION_SCREENSHOTS_MAX } from '../../decisions/decision-screenshots.js';
import { DECISION_OPTION_PROPERTIES } from './watcher-tools.js';

export const DECISION_MCP_TOOLS = [{
  name: 'decision_request', readOnly: false,
  description: 'Create a decision card with 2–4 options, recommended option id and one-sentence why (plus optional screenshots to compare designs or UI states). Only the human can resolve it. Retry with the same idempotency_key, or decision_id to read/wait on a card created by this chat. Each wait is capped at 24 seconds. Inna odpowiedź… is always available. After creating the card, show it with widget_show { type: "decision", props: { decision_id } } so the human can resolve it inline; any chat in this workspace can show the card.',
  inputSchema: { type: 'object', properties: {
    ...DECISION_OPTION_PROPERTIES,
    title: { type: 'string' }, summary: { type: 'string' }, kind: { type: 'string' },
    idempotency_key: { type: 'string' }, decision_id: { type: 'string' },
    onTimeout: { type: 'string', enum: ['nothing', 'reject', 'recommended'] },
    wait_ms: { type: 'integer', minimum: 0, maximum: DECISION_WAIT_MAX_MS },
    screenshots: {
      type: 'array',
      description: `Optional screenshots (png, jpeg or webp, max ${DECISION_SCREENSHOTS_MAX} per card) shown on the decision card. Pass { path } (workspace, data/uploads, or browser_screenshot path) or { base64 }, with optional label, caption, and option_id to link a screenshot to a specific option.`,
      items: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          base64: { type: 'string' },
          filename: { type: 'string' },
          label: { type: 'string' },
          caption: { type: 'string' },
          option_id: { type: 'string' },
        },
      },
    },
  } },
  async handler(args, { client, session, signal }) {
    requireClientMethod(client, 'decisionRequest');
    const ctx = resolveCretliToolContext(session);
    const result = await client.decisionRequest({ ...args, workspaceFolder: ctx.workspaceFolder,
      chatId: ctx.chatId, idempotencyKey: args.idempotency_key, decisionId: args.decision_id,
      waitMs: Math.min(DECISION_WAIT_MAX_MS, Math.max(0, Number(args.wait_ms) || 0)),
    }, { signal });
    return mcpToolResult(`decision_request: ${result.decision?.status || 'pending'}`, result);
  },
}];
