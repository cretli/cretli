#!/usr/bin/env node
/**
 * Stdio MCP server with MCP Apps tools for tests/mcp-apps-*.test.js.
 * MCP_APPS_LOG_FILE receives one JSON line per initialize / tools/list / resources/read request.
 * MCP_APPS_LIST_DELAY_MS delays every tools/list reply (slow catalog). The View HTML carries the
 * process id, so two connections (two processes) serve different HTML under the same URI.
 */

import fs from 'node:fs';
import { createInterface } from 'node:readline';

const LOG = String(process.env.MCP_APPS_LOG_FILE || '').trim();
const BIG_BYTES = 2 * 1024 * 1024 + 16;
const LIST_DELAY_MS = Number(process.env.MCP_APPS_LIST_DELAY_MS) || 0;

const TOOLS = [
  { name: 'plain', description: 'No UI.', inputSchema: { type: 'object' } },
  {
    name: 'ui_def',
    description: 'UI declared on the definition only.',
    inputSchema: { type: 'object' },
    _meta: { ui: { resourceUri: 'ui://fx/def.html', csp: { connectDomains: ['https://api.example.com'] }, prefersBorder: false } },
  },
  { name: 'ui_result', description: 'UI only in the call result.', inputSchema: { type: 'object' } },
  { name: 'ui_arg', description: 'View chosen by the id argument (ui://fx/arg-<id>.html).', inputSchema: { type: 'object' } },
  { name: 'ui_flat', description: 'Legacy flat key in the call result.', inputSchema: { type: 'object' } },
  { name: 'ui_big', description: 'Oversize View.', inputSchema: { type: 'object' }, _meta: { 'ui/resourceUri': 'ui://fx/big.html' } },
  {
    name: 'app_only',
    description: 'Callable only from the View.',
    inputSchema: { type: 'object' },
    _meta: { ui: { resourceUri: 'ui://fx/def.html', visibility: ['app'] } },
  },
];

function log(entry) {
  if (LOG) fs.appendFileSync(LOG, `${JSON.stringify(entry)}\n`);
}

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

function html(uri) {
  if (uri === 'ui://fx/big.html') return `<!doctype html><p>${'x'.repeat(BIG_BYTES)}</p>`;
  return `<!doctype html><title>${uri}</title><p>view ${process.pid}</p>`;
}

createInterface({ input: process.stdin }).on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line.trim());
  } catch {
    return;
  }
  const { id, method, params } = message;
  if (method === 'initialize') {
    log({ method, capabilities: params?.capabilities || null });
    reply(id, {
      protocolVersion: String(params?.protocolVersion || '2025-03-26'),
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: 'cretli-mcp-apps-fixture', version: '1.0.0' },
    });
    return;
  }
  if (String(method || '').startsWith('notifications/')) return;
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') {
    log({ method });
    if (LIST_DELAY_MS) {
      setTimeout(() => reply(id, { tools: TOOLS }), LIST_DELAY_MS);
      return;
    }
    return reply(id, { tools: TOOLS });
  }
  if (method === 'tools/call') {
    const name = String(params?.name || '');
    const content = [{ type: 'text', text: `ran:${name}` }];
    if (name === 'ui_result') return reply(id, { content, _meta: { ui: { resourceUri: 'ui://fx/result.html' } } });
    if (name === 'ui_arg') {
      const argId = String(params?.arguments?.id || '');
      return reply(id, { content: [{ type: 'text', text: `ran:ui_arg:${argId}` }], _meta: { ui: { resourceUri: `ui://fx/arg-${argId}.html` } } });
    }
    if (name === 'ui_flat') return reply(id, { content, _meta: { 'ui/resourceUri': 'ui://fx/flat.html' } });
    if (name === 'ui_def') return reply(id, { content, structuredContent: { value: 'ui-def' }, isError: false });
    return reply(id, { content });
  }
  if (method === 'resources/read') {
    const uri = String(params?.uri || '');
    log({ method, uri });
    return reply(id, {
      contents: [{ uri, mimeType: 'text/html;profile=mcp-app', text: html(uri), _meta: { ui: { prefersBorder: true } } }],
    });
  }
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } })}\n`);
});
