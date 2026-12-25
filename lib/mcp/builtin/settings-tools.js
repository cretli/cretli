import { requireClientMethod } from './client-scope.js';
import { mcpToolResult } from './result.js';
import { WIDGET_MCP_TOOLS } from './widget-tools.js';

export const SETTINGS_MCP_TOOLS = [
  {
    name: 'settings_get', readOnly: true,
    description: 'List supported global settings, stored values (null means default), types and approval requirements. For project visibility use project_ws_list/update. For titles and replies use chat_settings.',
    inputSchema: { type: 'object', properties: {} },
    async handler(_args, { client }) {
      requireClientMethod(client, 'globalSettings');
      const result = await client.globalSettings(null);
      return mcpToolResult(JSON.stringify(result), result);
    },
  },
  {
    name: 'settings_set', readOnly: false,
    description: 'Change one global setting explicitly requested by the user. See settings_get. For sensitive changes return the cretli-widget line verbatim on its own line. Only human approval applies the exact change. Never retry a pending change.',
    inputSchema: { type: 'object', properties: { key: { type: 'string' }, value: { anyOf: [
      { type: 'boolean' }, { type: 'integer' }, { type: 'string' },
    ] } }, required: ['key', 'value'], additionalProperties: false },
    async handler(args, context) {
      requireClientMethod(context.client, 'globalSettings');
      const result = await context.client.globalSettings({ key: args.key, value: args.value });
      if (!result.pending) return mcpToolResult(JSON.stringify(result), result, result.ok === false);
      const widget = WIDGET_MCP_TOOLS.find(tool => tool.name === 'widget_show');
      const response = await widget.handler({ type: 'decision', props: { decision_id: result.decision_id } }, context);
      return { ...response, structuredContent: result };
    },
  },
];
