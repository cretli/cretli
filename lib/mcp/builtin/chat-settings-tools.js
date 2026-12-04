/**
 * Builtin MCP tools behind Settings → Chat (Automatic chat titles & Quick replies):
 * read current values and apply a narrow, validated patch when explicitly requested
 * by the user in a top-level Agent chat.
 */

import { requireClientMethod } from './client-scope.js';
import { mcpToolResult } from './result.js';

export const CHAT_SETTINGS_TOOL_NAMES = Object.freeze({
  get: 'chat_settings',
  patch: 'chat_settings_set',
});

/**
 * @param {Record<string, any>} result
 * @returns {Record<string, any>}
 */
function jsonResult(result) {
  return mcpToolResult(JSON.stringify(result, null, 2), result);
}

export const CHAT_SETTINGS_MCP_TOOLS = Object.freeze([
  {
    name: CHAT_SETTINGS_TOOL_NAMES.get,
    readOnly: true,
    description: 'Read safe Settings → Chat configuration: `autoTitle` (mode, source, provider, model) and `chatQuickReplies` (enabled, sendImmediately, replies, workspaceReplies, aiSuggestions including summaryMode), plus allowed enum values. Never exposes API keys or secrets. Read-only.',
    inputSchema: { type: 'object', properties: {} },
    async handler(_args, { client }) {
      requireClientMethod(client, 'chatSettings');
      return jsonResult(await client.chatSettings({ op: 'get' }));
    },
  },
  {
    name: CHAT_SETTINGS_TOOL_NAMES.patch,
    readOnly: false,
    description: 'Use ONLY when the user explicitly asked to change Automatic chat titles (`autoTitle`) or Quick replies (`chatQuickReplies`) settings in this chat; never on your own initiative. '
      + 'Allows patching `autoTitle` (mode: off|first|continuous, source: server|agent|both|quick_replies, provider, model) and/or `chatQuickReplies` (enabled, sendImmediately, replies, workspaceReplies, aiSuggestions including summaryMode: off|on_title_change|every_turn). '
      + 'Agent mode in a top-level chat only: refused in Plan/Ask, Scout, Watcher cycles, widget chats and delegation children.',
    inputSchema: {
      type: 'object',
      properties: {
        autoTitle: {
          type: 'object',
          description: 'Partial patch for Automatic chat titles.',
          properties: {
            mode: { type: 'string', enum: ['off', 'first', 'continuous'] },
            source: { type: 'string', enum: ['server', 'agent', 'both', 'quick_replies'] },
            provider: { type: 'string' },
            model: { type: 'string' },
          },
          additionalProperties: false,
        },
        chatQuickReplies: {
          type: 'object',
          description: 'Partial patch for Quick replies and AI contextual suggestions.',
          properties: {
            enabled: { type: 'boolean' },
            sendImmediately: { type: 'boolean' },
            replies: { type: ['array', 'null'], items: { type: 'string' } },
            workspaceReplies: { type: 'object' },
            aiSuggestions: {
              type: 'object',
              properties: {
                enabled: { type: 'boolean' },
                learnFromHistory: { type: 'boolean' },
                summaryMode: { type: 'string', enum: ['off', 'on_title_change', 'every_turn'] },
                provider: { type: 'string' },
                model: { type: 'string' },
              },
              additionalProperties: false,
            },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    async handler(args, { client, session }) {
      requireClientMethod(client, 'chatSettings');
      const mode = typeof session?.getMode === 'function' ? session.getMode() : session?.mode;
      return jsonResult(await client.chatSettings({ ...(args || {}), op: 'patch', mode: String(mode || '') }));
    },
  },
]);
